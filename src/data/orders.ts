import { groupStockValue, stockGroupKey, stockRollup } from "@/lib/commerce/variants";
import { createServerFn } from "@tanstack/react-start";
import { getRequest } from "@tanstack/react-start/server";
import { and, asc, count, desc, eq, inArray, isNull } from "drizzle-orm";
import { getDb } from "@/db";
import {
  orders,
  order_messages,
  products,
  product_variations,
  promotions,
  promo_codes,
  store_settings,
  user as userTable,
} from "@/db/schema";
import { applyPromo } from "@/lib/commerce/promotions";
import { promoCodeDiscount } from "@/lib/commerce/promo-code";
import { notifyNewOrder, notifyOrderShipped, sendCustomerMessage } from "@/lib/integrations/notify";
import { notifyPosOfOrder, notifyPosOfOrderStatus } from "@/lib/integrations/pos-sync";
import { deriveFbc } from "@/lib/integrations/meta-capi";
import { assertBuyerInCambodia } from "@/lib/geo.server";
import { isRateLimited, clientIp } from "@/lib/rate-limit";
import {
  getSessionUser,
  requireAdmin,
  requireOrderViewer,
  requireStaff,
  requireUser,
} from "./_auth";

type OrderItem = { id: string; title: string; qty: number; price: number };

// listOrders decorates each stored line item with the product's thumbnail and
// canonical product id (variation lines resolve to their parent product), so
// the admin table can show a clickable image without denormalizing images
// into the order JSON.
type OrderItemWithImage = OrderItem & { product_id: string; image_url: string | null };

// Order line ids are either a simple product id or a product_variation id.
type CreateOrderInput = {
  items: { id: string; title: string; qty: number }[];
  customer_name: string;
  customer_email: string;
  customer_phone: string;
  address: string;
  city: string;
  location_lat?: number | null;
  location_lng?: number | null;
  promo_code?: string | null;
  scheduled_at?: string | null;
  delivery_method?: string | null;
  payment_method?: string | null;
};

// Flat-rate shipping below the free-delivery threshold (kept in sync with the
// store-front summary in checkout.tsx).
const SHIPPING_FEE = 2.5;

// scheduled_at is stored as a bare "YYYY-MM-DDTHH:mm" local wall-clock string
// (see schedMode/schedDate/schedTime in checkout.tsx) -- no timezone info,
// and every other place in this app that displays it (admin/orders.tsx,
// notify.ts's formatSchedule) treats it as literal Cambodia local time.
// Appending the fixed +07:00 offset (Cambodia has no DST) turns it into an
// unambiguous instant before handing it to POS, which would otherwise parse
// the bare string as UTC and silently shift it off by 7 hours.
function scheduledAtToIso(scheduledAt: string | null): string | null {
  if (!scheduledAt) return null;
  const d = new Date(`${scheduledAt}:00+07:00`);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

// ASAP delivery isn't offered after store close — mirrors the UI guard in
// checkout.tsx, re-checked here since a scripted request would skip it
// entirely. The Worker runtime clock is UTC regardless of visitor location,
// so convert to Cambodia's fixed +7h offset (no DST) before comparing.
const STORE_CLOSE_MINUTES = 21 * 60; // 9:00 PM, Cambodia time
function cambodiaMinutesNow(): number {
  const d = new Date(Date.now() + 7 * 60 * 60 * 1000);
  return d.getUTCHours() * 60 + d.getUTCMinutes();
}

const parseItems = (row: typeof orders.$inferSelect) => ({
  ...row,
  items: JSON.parse(row.items || "[]") as OrderItem[],
});

// Alert the store (Telegram + email) that a confirmed order is ready to fulfil.
// Called immediately for COD, but deferred to the payment-confirmed path for
// KHQR so the store is never pinged for an order that was never paid.
async function notifyOrderPlaced(row: typeof orders.$inferSelect, items: OrderItem[]) {
  await notifyNewOrder({
    id: row.id,
    total: row.total,
    items,
    customer_name: row.customer_name,
    customer_email: row.customer_email,
    customer_phone: row.customer_phone,
    address: row.address,
    city: row.city,
    postal_code: row.postal_code,
    location_lat: row.location_lat,
    location_lng: row.location_lng,
    scheduled_at: row.scheduled_at,
    delivery_method: row.delivery_method,
  });
}

// Flip a KHQR order to paid and notify the store. Idempotent — a duplicate
// webhook (or the mock confirm firing twice) is a no-op. Server-only; called
// from the payment callback (src/start.ts) and the mock confirm (src/data/payments.ts).
export async function markOrderPaid(orderId: string, ref?: string | null) {
  const db = getDb();
  const [row] = await db.select().from(orders).where(eq(orders.id, orderId));
  if (!row) throw new Error("Order not found");
  if (row.payment_status === "paid") return { ok: true, alreadyPaid: true };

  await db
    .update(orders)
    .set({
      payment_status: "paid",
      paid_at: new Date().toISOString(),
      payment_ref: ref ?? row.payment_ref,
      // Awaiting-payment orders join the normal queue once paid.
      status: row.status === "awaiting_payment" ? "pending" : row.status,
    })
    .where(eq(orders.id, orderId));

  await notifyOrderPlaced(row, JSON.parse(row.items || "[]") as OrderItem[]);
  return { ok: true, alreadyPaid: false };
}

export const listOrders = createServerFn({ method: "GET" }).handler(async () => {
  await requireOrderViewer();
  const db = getDb();
  const rows = await db.select().from(orders).orderBy(desc(orders.created_at));
  const parsed = rows.map(parseItems);

  // Full catalog scans (small tables) rather than inArray over every item id
  // accumulated across all orders — D1 caps bound parameters per query.
  const [prods, vars] = await Promise.all([
    db.select({ id: products.id, image_url: products.image_url }).from(products),
    db
      .select({ id: product_variations.id, product_id: product_variations.product_id })
      .from(product_variations),
  ]);
  const imageByProduct = new Map(prods.map((p) => [p.id, p.image_url]));
  const parentByVariation = new Map(vars.map((v) => [v.id, v.product_id]));

  // Unread customer replies per order, for the "new reply" badge in the admin table.
  const unreadRows = await db
    .select({ order_id: order_messages.order_id, n: count() })
    .from(order_messages)
    .where(and(eq(order_messages.direction, "in"), isNull(order_messages.read_at)))
    .groupBy(order_messages.order_id);
  const unreadByOrder = new Map(unreadRows.map((r) => [r.order_id, r.n]));

  return parsed.map((o) => ({
    ...o,
    unread_replies: unreadByOrder.get(o.id) ?? 0,
    items: o.items.map((it): OrderItemWithImage => {
      const product_id = parentByVariation.get(it.id) ?? it.id;
      return { ...it, product_id, image_url: imageByProduct.get(product_id) ?? null };
    }),
  }));
});

export const createOrder = createServerFn({ method: "POST" })
  .inputValidator((d: CreateOrderInput) => {
    const deliveryMethod = d.delivery_method === "pickup" ? "pickup" : "delivery";
    if (
      deliveryMethod === "delivery" &&
      !d.scheduled_at &&
      cambodiaMinutesNow() >= STORE_CLOSE_MINUTES
    ) {
      throw new Error("We're closed for ASAP delivery right now — please choose a pre-order time.");
    }
    return d;
  })
  .handler(async ({ data }) => {
    // Scripted order spam otherwise has no cost: COD needs no upfront payment,
    // and each fake order depletes real tracked stock and fires a Telegram/
    // email notification. 8 orders / 10 min per IP comfortably covers a real
    // shopper placing a couple of orders (gifts, re-orders) in one sitting.
    if (
      await isRateLimited(`order:${clientIp(getRequest())}`, { limit: 8, windowSeconds: 600 })
    ) {
      throw new Error("Too many orders from this connection recently. Please try again shortly.");
    }

    assertBuyerInCambodia();
    // Guest checkout: a session is optional. Logged-in orders are stamped with
    // the user id; guest orders carry null and rely on the typed contact fields.
    const user = await getSessionUser();
    const db = getDb();

    const rawItems = Array.isArray(data.items) ? data.items : [];
    if (rawItems.length === 0) throw new Error("Your cart is empty");

    // SECURITY: never trust client-sent prices or totals. Re-price every line
    // from the DB (matching either a simple product or a variation id) and
    // recompute the total + shipping server-side.
    const ids = rawItems.map((i) => i.id).filter(Boolean);
    const [prodRows, varRows, settingsRows] = await Promise.all([
      db
        .select({
          id: products.id,
          price: products.price,
          sale_price: products.sale_price,
          stock: products.stock,
          promotion_id: products.promotion_id,
        })
        .from(products)
        .where(inArray(products.id, ids)),
      db
        .select({
          id: product_variations.id,
          price: product_variations.price,
          sale_price: product_variations.sale_price,
          product_id: product_variations.product_id,
        })
        .from(product_variations)
        .where(inArray(product_variations.id, ids)),
      db.select().from(store_settings).limit(1),
    ]);

    // A variation's discount comes from its parent product's promotion, so fetch
    // those parents, then load every referenced promotion once.
    const parentIds = [...new Set(varRows.map((v) => v.product_id))];
    const parents = parentIds.length
      ? await db
          .select({ id: products.id, promotion_id: products.promotion_id })
          .from(products)
          .where(inArray(products.id, parentIds))
      : [];
    // Stock is counted per stock group (same flavor / ml-L size), so load every
    // sibling of the ordered variations, not just the ordered rows.
    const siblings = parentIds.length
      ? await db
          .select({
            id: product_variations.id,
            product_id: product_variations.product_id,
            flavor: product_variations.flavor,
            weight: product_variations.weight,
            stock: product_variations.stock,
          })
          .from(product_variations)
          .where(inArray(product_variations.product_id, parentIds))
      : [];
    const promoIdByParent = new Map(parents.map((p) => [p.id, p.promotion_id]));
    const promoIds = [
      ...new Set(
        [...prodRows.map((p) => p.promotion_id), ...parents.map((p) => p.promotion_id)].filter(
          (id): id is string => !!id,
        ),
      ),
    ];
    const promoRows = promoIds.length
      ? await db.select().from(promotions).where(inArray(promotions.id, promoIds))
      : [];
    const promoById = new Map(promoRows.map((p) => [p.id, p]));
    const now = Date.now();

    // SECURITY: re-price from the DB and apply any live promotion discount here
    // — the server is the single source of truth for what the customer is
    // charged, regardless of what the client showed. applyPromo never raises the
    // price (an expired offer simply falls back to sale_price/price).
    const priceById = new Map<string, number>();
    for (const p of prodRows) {
      const promo = p.promotion_id ? promoById.get(p.promotion_id) : undefined;
      priceById.set(p.id, applyPromo(p.sale_price ?? p.price, promo, now));
    }
    for (const v of varRows) {
      const pid = promoIdByParent.get(v.product_id);
      const promo = pid ? promoById.get(pid) : undefined;
      priceById.set(v.id, applyPromo(v.sale_price ?? v.price, promo, now));
    }

    const items: OrderItem[] = rawItems.map((i) => {
      const price = priceById.get(i.id);
      if (price == null) throw new Error("One or more items are no longer available");
      const qty = Math.floor(Number(i.qty));
      if (!Number.isFinite(qty) || qty < 1 || qty > 999) throw new Error("Invalid quantity");
      return { id: i.id, title: String(i.title ?? "").slice(0, 200), qty, price };
    });

    // Inventory guard. null stock = untracked (always available); a number is a
    // tracked count. Block the order if any tracked line is short — checked
    // against the summed quantity per stock pool, before anything is written.
    // A simple product is its own pool; a variation line draws from its stock
    // group (see stockGroupKey), shared with the siblings in that group.
    const stockById = new Map<string, number | null>();
    for (const p of prodRows) stockById.set(p.id, p.stock);
    const groupKeyOf = (v: { product_id: string; flavor: string | null; weight: string }) =>
      `${v.product_id}::${stockGroupKey(v)}`;
    const groupMembers = new Map<string, typeof siblings>();
    for (const v of siblings) {
      const key = groupKeyOf(v);
      groupMembers.set(key, [...(groupMembers.get(key) ?? []), v]);
    }
    for (const [key, members] of groupMembers) stockById.set(key, groupStockValue(members));
    const siblingById = new Map(siblings.map((v) => [v.id, v]));
    const poolIdByLine = new Map<string, string>(
      varRows.map((v) => [
        v.id,
        groupKeyOf(siblingById.get(v.id) ?? { ...v, flavor: null, weight: "" }),
      ]),
    );
    const neededById = new Map<string, number>();
    for (const i of items) {
      const poolId = poolIdByLine.get(i.id) ?? i.id;
      neededById.set(poolId, (neededById.get(poolId) ?? 0) + i.qty);
    }
    for (const [id, need] of neededById) {
      const stock = stockById.get(id);
      if (stock != null && need > stock) {
        const title =
          items.find((i) => (poolIdByLine.get(i.id) ?? i.id) === id)?.title ?? "An item";
        throw new Error(
          stock <= 0 ? `${title} is out of stock.` : `Only ${stock} of "${title}" left in stock.`,
        );
      }
    }

    const subtotal = items.reduce((sum, i) => sum + i.price * i.qty, 0);

    // Apply a promo code if one was entered and is still active. Recomputed
    // server-side from the DB — the client's quoted discount is never trusted.
    let discount = 0;
    let appliedCode: string | null = null;
    const codeInput = data.promo_code?.trim().toUpperCase();
    if (codeInput) {
      const [pc] = await db.select().from(promo_codes).where(eq(promo_codes.code, codeInput));
      if (pc && pc.active) {
        discount = promoCodeDiscount(pc.type, pc.value, subtotal);
        if (discount > 0) appliedCode = pc.code;
      }
    }
    const discountedSubtotal = Math.max(0, Math.round((subtotal - discount) * 100) / 100);

    // Pickup skips delivery entirely — no fee regardless of order size.
    const deliveryMethod = data.delivery_method === "pickup" ? "pickup" : "delivery";
    const threshold = Number(settingsRows[0]?.free_shipping_threshold ?? 50);
    const shipping =
      deliveryMethod === "pickup" || discountedSubtotal >= threshold || discountedSubtotal === 0
        ? 0
        : SHIPPING_FEE;
    const total = Math.round((discountedSubtotal + shipping) * 100) / 100;

    // KHQR orders wait in "awaiting_payment" until the gateway confirms; COD
    // orders go straight into the fulfilment queue as "pending".
    const method = data.payment_method === "khqr" ? "khqr" : "cod";

    const [row] = await db
      .insert(orders)
      .values({
        user_id: user?.id ?? null,
        total,
        discount,
        promo_code: appliedCode,
        status: method === "khqr" ? "awaiting_payment" : "pending",
        payment_method: method,
        payment_status: "unpaid",
        items: JSON.stringify(items),
        customer_name: data.customer_name?.trim() || user?.name || null,
        customer_email: data.customer_email?.trim() || user?.email || null,
        customer_phone: data.customer_phone?.trim() || null,
        address: deliveryMethod === "pickup" ? null : data.address?.trim() || null,
        city: deliveryMethod === "pickup" ? null : data.city?.trim() || null,
        location_lat: deliveryMethod === "pickup" ? null : (data.location_lat ?? null),
        location_lng: deliveryMethod === "pickup" ? null : (data.location_lng ?? null),
        scheduled_at: data.scheduled_at?.trim() || null,
        delivery_method: deliveryMethod,
      })
      .returning();

    // Keep the account's phone in sync with what the customer types at
    // checkout, so it ends up on the user record even without a profile edit.
    const phone = data.customer_phone?.trim();
    if (user?.id && phone) {
      await db.update(userTable).set({ phone }).where(eq(userTable.id, user.id));
    }

    // Deduct tracked inventory now that the order is committed. Untracked
    // (null) lines are skipped; counts are clamped at 0 as a belt-and-braces
    // guard even though the check above already prevents oversell.
    const nextByPool = new Map<string, number>();
    for (const [id, need] of neededById) {
      const stock = stockById.get(id);
      if (stock != null) nextByPool.set(id, Math.max(0, stock - need));
    }
    await Promise.all(
      [...nextByPool].map(([id, next]) => {
        const members = groupMembers.get(id);
        return members
          ? db
              .update(product_variations)
              .set({ stock: next })
              .where(
                inArray(
                  product_variations.id,
                  members.map((m) => m.id),
                ),
              )
          : db.update(products).set({ stock: next }).where(eq(products.id, id));
      }),
    );
    // Refresh the product-level rollup of each variable product that was touched.
    await Promise.all(
      parentIds.map((pid) => {
        const rows = siblings
          .filter((v) => v.product_id === pid)
          .map((v) => ({ ...v, stock: nextByPool.get(groupKeyOf(v)) ?? v.stock }));
        return db
          .update(products)
          .set({ stock: stockRollup(rows) })
          .where(eq(products.id, pid));
      }),
    );

    // Phase 8: give this order a matching order + invoice in POS too. This is
    // now the only path that pushes an online sale's stock to POS -- it used
    // to run alongside a separate "Phase 7" notifyPosOfSale nudge for the
    // same tracked top-level lines, which double-decremented POS's stock for
    // every linked product sold online (create_online_order's own deduct,
    // called below via notifyPosOfOrder, plus the Phase 7 nudge, both firing
    // for the same unit). A top-level product line links directly by its own
    // id; a sized line links via its parent product's id plus the
    // variation's own id -- POS's product_site_links keys a size under the
    // parent's siteProductId + variation_id (see NOVA-POS migration 0039),
    // so sending the variation id alone (as siteProductId) would never match
    // anything there and silently vanish.
    const productIdSet = new Set(prodRows.map((p) => p.id));
    const variationParentById = new Map(varRows.map((v) => [v.id, v.product_id]));
    const posItems = items.flatMap((i) => {
      if (productIdSet.has(i.id)) {
        return [{ siteProductId: i.id, quantity: i.qty, unitPrice: i.price, title: i.title }];
      }
      const parentId = variationParentById.get(i.id);
      return parentId
        ? [
            {
              siteProductId: parentId,
              variationId: i.id,
              quantity: i.qty,
              unitPrice: i.price,
              title: i.title,
            },
          ]
        : [];
    });
    if (posItems.length > 0) {
      // Best-effort: a missing/malformed cookie header must never block the order
      // itself from reaching POS, so this is read defensively rather than thrown.
      let fbc: string | undefined;
      try {
        const request = getRequest();
        fbc = deriveFbc(request.headers.get("cookie") ?? "", request.url);
      } catch {
        fbc = undefined;
      }

      await notifyPosOfOrder({
        siteOrderId: row.id,
        items: posItems,
        customerName: row.customer_name,
        customerPhone: row.customer_phone,
        customerEmail: row.customer_email,
        customerAddress: row.address,
        subtotal,
        discount,
        deliveryFee: shipping,
        total,
        paymentMethod: method === "khqr" ? "bank_qr" : "cash",
        deliveryAt: scheduledAtToIso(row.scheduled_at),
        fbc,
      });
    }

    // COD: notify the store now. KHQR: hold the notification until payment is
    // confirmed (markOrderPaid), so an unpaid online order never alerts the store.
    if (method === "cod") await notifyOrderPlaced(row, items);

    return { ok: true, id: row.id, total, payment_method: method };
  });

export const listMyOrders = createServerFn({ method: "GET" }).handler(async () => {
  const user = await requireUser();
  const rows = await getDb()
    .select()
    .from(orders)
    .where(eq(orders.user_id, user.id))
    .orderBy(desc(orders.created_at));
  return rows.map(parseItems);
});

export const countPendingOrders = createServerFn({ method: "GET" }).handler(async () => {
  await requireStaff();
  const [r] = await getDb().select({ n: count() }).from(orders).where(eq(orders.status, "pending"));
  return r?.n ?? 0;
});

// Public on purpose: the homepage stats banner shows this to anonymous
// visitors. Returns a bare count only — no order rows, no customer data — so
// there is nothing here that requires a session.
export const countShippedOrders = createServerFn({ method: "GET" }).handler(async () => {
  const [r] = await getDb()
    .select({ n: count() })
    .from(orders)
    .where(inArray(orders.status, ["shipped", "completed"]));
  return r?.n ?? 0;
});

export const updateOrderStatus = createServerFn({ method: "POST" })
  .inputValidator((d: { id: string; status: string }) => d)
  .handler(async ({ data }) => {
    await requireStaff();
    const db = getDb();
    const [before] = await db.select().from(orders).where(eq(orders.id, data.id));
    if (!before) throw new Error("Order not found");
    await db.update(orders).set({ status: data.status }).where(eq(orders.id, data.id));

    // Phase 8: keep POS's copy of this order (if it has one -- see
    // notifyPosOfOrder) in step with whatever staff set it to here.
    if (data.status !== before.status) {
      await notifyPosOfOrderStatus(before.id, data.status);
    }

    // Notify on the transition into "shipped" — but only if a tracking link is
    // already set. Normally the link is added after shipping (the admin input
    // only appears once shipped), so the email is sent from updateOrderTracking
    // instead. This branch covers the rare case the link was set beforehand.
    if (data.status === "shipped" && before.status !== "shipped" && before.tracking_url) {
      await notifyOrderShipped({
        id: before.id,
        items: JSON.parse(before.items || "[]") as OrderItem[],
        total: before.total,
        customer_name: before.customer_name,
        customer_email: before.customer_email,
        tracking_url: before.tracking_url,
      });
    }
    return { ok: true };
  });

export const updateOrderTracking = createServerFn({ method: "POST" })
  .inputValidator((d: { id: string; tracking_url: string }) => d)
  .handler(async ({ data }) => {
    await requireStaff();
    const db = getDb();
    const [before] = await db.select().from(orders).where(eq(orders.id, data.id));
    if (!before) throw new Error("Order not found");
    const url = data.tracking_url.trim() || null;
    await db.update(orders).set({ tracking_url: url }).where(eq(orders.id, data.id));

    // First time a link is added to an already-shipped order → notify the
    // customer with the track button. Editing an existing link won't re-send.
    if (url && before.status === "shipped" && !before.tracking_url) {
      await notifyOrderShipped({
        id: before.id,
        items: JSON.parse(before.items || "[]") as OrderItem[],
        total: before.total,
        customer_name: before.customer_name,
        customer_email: before.customer_email,
        tracking_url: url,
      });
    }
    return { ok: true };
  });

export const sendOrderMessage = createServerFn({ method: "POST" })
  .inputValidator((d: { id: string; subject: string; message: string }) => d)
  .handler(async ({ data }) => {
    const staff = await requireStaff();
    const subject = data.subject.trim();
    const message = data.message.trim();
    if (!subject || !message) throw new Error("Subject and message are required");
    if (subject.length > 200 || message.length > 5000) throw new Error("Message is too long");
    const [order] = await getDb().select().from(orders).where(eq(orders.id, data.id));
    if (!order) throw new Error("Order not found");
    const to = order.customer_email?.trim();
    if (!to) throw new Error("This order has no customer email");
    await sendCustomerMessage({
      to,
      customerName: order.customer_name,
      orderId: order.id,
      subject,
      message,
    });
    await getDb().insert(order_messages).values({
      order_id: order.id,
      direction: "out",
      subject,
      body: message,
      sender: staff.email,
    });
    return { ok: true };
  });

export const countUnreadReplies = createServerFn({ method: "GET" }).handler(async () => {
  await requireStaff();
  const [r] = await getDb()
    .select({ n: count() })
    .from(order_messages)
    .where(and(eq(order_messages.direction, "in"), isNull(order_messages.read_at)));
  return r?.n ?? 0;
});

export const markOrderMessagesRead = createServerFn({ method: "POST" })
  .inputValidator((d: { orderId: string }) => d)
  .handler(async ({ data }) => {
    await requireStaff();
    await getDb()
      .update(order_messages)
      .set({ read_at: new Date().toISOString() })
      .where(
        and(
          eq(order_messages.order_id, data.orderId),
          eq(order_messages.direction, "in"),
          isNull(order_messages.read_at),
        ),
      );
    return { ok: true };
  });

export const listOrderMessages = createServerFn({ method: "GET" })
  .inputValidator((d: { id: string }) => d)
  .handler(async ({ data }) => {
    await requireOrderViewer();
    return getDb()
      .select()
      .from(order_messages)
      .where(eq(order_messages.order_id, data.id))
      .orderBy(asc(order_messages.created_at));
  });

// Removes messages from the admin chat history only — an email that was already
// sent can't be recalled from the customer's inbox.
export const deleteOrderMessage = createServerFn({ method: "POST" })
  .inputValidator((d: { id: string }) => d)
  .handler(async ({ data }) => {
    await requireStaff();
    await getDb().delete(order_messages).where(eq(order_messages.id, data.id));
    return { ok: true };
  });

export const clearOrderMessages = createServerFn({ method: "POST" })
  .inputValidator((d: { orderId: string }) => d)
  .handler(async ({ data }) => {
    await requireStaff();
    await getDb().delete(order_messages).where(eq(order_messages.order_id, data.orderId));
    return { ok: true };
  });

export const deleteOrder = createServerFn({ method: "POST" })
  .inputValidator((d: { id: string }) => d)
  .handler(async ({ data }) => {
    await requireAdmin();
    await getDb().delete(orders).where(eq(orders.id, data.id));
    return { ok: true };
  });
