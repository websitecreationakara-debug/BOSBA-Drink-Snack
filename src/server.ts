import "./lib/error-capture";

import { env } from "cloudflare:workers";
import { eq, and, like, asc, inArray } from "drizzle-orm";
import { consumeLastCapturedError } from "./lib/error-capture";
import { renderErrorPage } from "./lib/error-page";
import { getDb } from "./db";
import {
  products,
  product_variations,
  product_images,
  product_tabs,
  orders,
  categories,
} from "./db/schema";
import { publishQueuedSocialPosts } from "./data/social";
import { stockGroupKey, stockRollup } from "./lib/commerce/variants";
import { handleInboundEmail, type InboundEmail } from "./lib/integrations/inbound-email.server";
import { timingSafeEqual } from "./lib/timing-safe-equal";

// Bearer-token checks always go through `timingSafeEqual` rather than
// `auth === \`Bearer ${secret}\`` directly, so a wrong guess can't be narrowed
// down byte-by-byte via response timing.
function bearerMatches(auth: string | null, secret: string | undefined): boolean {
  if (!secret || !auth) return false;
  return timingSafeEqual(auth, `Bearer ${secret}`);
}

type ServerEntry = {
  fetch: (request: Request, env: unknown, ctx: unknown) => Promise<Response> | Response;
};

// Content-Security-Policy. 'unsafe-inline' is required for scripts because the
// app ships inline scripts (TikTok pixel, install-prompt capture, JSON-LD) plus
// TanStack Start's hydration scripts — a nonce-based policy would be a larger
// change. The host allowlists still constrain which external origins may load
// scripts/connect/frame, and frame-ancestors/base-uri/object-src close the
// clickjacking and base-tag vectors. Origins map to real usage: google/gstatic
// = reCAPTCHA, analytics.tiktok = pixel, connect.facebook.net = Meta Pixel
// (fbevents.js) and www.facebook.com = its event transport (beacon in
// connect-src, the iframe/form fallbacks in frame-src/form-action, plus the
// Event Setup Tool loader signals/iwl.js in script-src),
// cloudflareinsights = CF Web Analytics (edge-injected), planifyx = webchat
// widget, nominatim = checkout address lookup, fonts.* = Google Fonts,
// youtube.com = product video embeds (src/lib/youtube.ts).
const CSP = [
  "default-src 'self'",
  "base-uri 'self'",
  "object-src 'none'",
  "frame-ancestors 'self'",
  "form-action 'self' https://www.facebook.com",

  "script-src 'self' 'unsafe-inline' https://www.google.com https://www.gstatic.com https://analytics.tiktok.com https://connect.facebook.net https://www.facebook.com https://m.facebook.com https://static.cloudflareinsights.com https://botcommerce.planifyx.com",

  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",

  "font-src 'self' data: https://fonts.gstatic.com",

  "img-src 'self' data: blob: https:",

  "connect-src 'self' https://nominatim.openstreetmap.org https://www.google.com https://analytics.tiktok.com https://www.facebook.com https://m.facebook.com https://connect.facebook.net https://static.cloudflareinsights.com https://cloudflareinsights.com https://signals.birch.click",

  "frame-src 'self' https://www.google.com https://www.facebook.com https://botcommerce.planifyx.com https://www.youtube.com",

  "worker-src 'self' blob:",

  "manifest-src 'self'",

  "upgrade-insecure-requests",
].join("; ");

const SECURITY_HEADERS: Record<string, string> = {
  "Content-Security-Policy": CSP,
  "Strict-Transport-Security": "max-age=31536000; includeSubDomains; preload",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "SAMEORIGIN",
  "Referrer-Policy": "strict-origin-when-cross-origin",
  // geolocation stays self-enabled: checkout's "use my location" needs it.
  "Permissions-Policy": "camera=(), microphone=(), geolocation=(self)",
};

// Applied at the Worker boundary so every dynamic response (SSR HTML, API,
// media, sitemap, redirects, error page) carries them. Static assets are served
// by the CDN edge before the Worker and don't need a CSP. Rebuilds the response
// because some upstream responses (e.g. Response.redirect) have immutable headers.
function withSecurityHeaders(response: Response): Response {
  const headers = new Headers(response.headers);
  for (const [key, value] of Object.entries(SECURITY_HEADERS)) {
    if (!headers.has(key)) headers.set(key, value);
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

let serverEntryPromise: Promise<ServerEntry> | undefined;

async function getServerEntry(): Promise<ServerEntry> {
  if (!serverEntryPromise) {
    serverEntryPromise = import("@tanstack/react-start/server-entry").then(
      (m) => (m as { default?: ServerEntry }).default ?? (m as unknown as ServerEntry),
    );
  }
  return serverEntryPromise;
}

// Inbound side of Phase 7's POS<->site stock sync: NOVA POS is the source of
// truth for stock on products it also sells in-store, and pushes updates here
// after any counter sale or manual adjustment. Handled at the raw Worker
// boundary (before TanStack Start routing) since this fork has no other API
// routes yet -- keeps it simple and independent of the app router's auth.
async function handleStockSync(request: Request): Promise<Response> {
  const secret = (env as { STOCK_SYNC_SECRET?: string }).STOCK_SYNC_SECRET;
  const auth = request.headers.get("authorization");
  if (!bearerMatches(auth, secret)) {
    return new Response(JSON.stringify({ error: "Unauthorized" }), {
      status: 401,
      headers: { "content-type": "application/json" },
    });
  }

  let body: { productId?: string; stock?: number };
  try {
    body = await request.json();
  } catch {
    return new Response(JSON.stringify({ error: "Invalid JSON" }), {
      status: 400,
      headers: { "content-type": "application/json" },
    });
  }

  if (typeof body.productId !== "string" || typeof body.stock !== "number") {
    return new Response(JSON.stringify({ error: "Invalid payload" }), {
      status: 400,
      headers: { "content-type": "application/json" },
    });
  }

  await getDb()
    .update(products)
    .set({ stock: Math.max(0, Math.floor(body.stock)) })
    .where(eq(products.id, body.productId));

  return new Response(JSON.stringify({ ok: true }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

const POS_ORDER_STATUSES = ["pending", "processing", "shipped", "completed", "cancelled"];

// Inbound side of order status sync (POS -> site direction): NOVA POS calls
// this when staff change a synced order's status there, so this order's own
// admin view (src/routes/admin/orders.tsx) shows the same status instead of
// staying frozen at whatever it started as. Mirror of notifyPosOfOrderStatus
// in pos-sync.ts, which pushes the other direction. Deliberately a plain
// status write with no side effects (no restock, no notification) -- same as
// /api/order-status-sync on the POS side, so neither system double-processes
// something the other already handled for its own change.
async function handlePosOrderStatus(request: Request): Promise<Response> {
  const secret = (env as { STOCK_SYNC_SECRET?: string }).STOCK_SYNC_SECRET;
  const auth = request.headers.get("authorization");
  if (!bearerMatches(auth, secret)) {
    return new Response(JSON.stringify({ error: "Unauthorized" }), {
      status: 401,
      headers: { "content-type": "application/json" },
    });
  }

  let body: { siteOrderId?: string; status?: string };
  try {
    body = await request.json();
  } catch {
    return new Response(JSON.stringify({ error: "Invalid JSON" }), {
      status: 400,
      headers: { "content-type": "application/json" },
    });
  }

  if (
    typeof body.siteOrderId !== "string" ||
    typeof body.status !== "string" ||
    !POS_ORDER_STATUSES.includes(body.status)
  ) {
    return new Response(JSON.stringify({ error: "Invalid payload" }), {
      status: 400,
      headers: { "content-type": "application/json" },
    });
  }

  await getDb().update(orders).set({ status: body.status }).where(eq(orders.id, body.siteOrderId));

  return new Response(JSON.stringify({ ok: true }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

// Inbound side of order delete sync (POS -> site direction): NOVA POS calls this
// when staff delete a synced order there, so the same order doesn't linger in this
// site's admin. Deliberately a plain row delete with no side effects (no restock,
// no notification) -- POS already gave the stock back and pushes the new counts
// through /api/stock-sync, so restocking here too would double-count it. Deleting
// an order that's already gone is fine (ok, nothing to do).
async function handlePosOrderDelete(request: Request): Promise<Response> {
  const secret = (env as { STOCK_SYNC_SECRET?: string }).STOCK_SYNC_SECRET;
  const auth = request.headers.get("authorization");
  if (!bearerMatches(auth, secret)) {
    return new Response(JSON.stringify({ error: "Unauthorized" }), {
      status: 401,
      headers: { "content-type": "application/json" },
    });
  }

  let body: { siteOrderId?: string };
  try {
    body = await request.json();
  } catch {
    return new Response(JSON.stringify({ error: "Invalid JSON" }), {
      status: 400,
      headers: { "content-type": "application/json" },
    });
  }

  if (typeof body.siteOrderId !== "string" || !body.siteOrderId.trim()) {
    return new Response(JSON.stringify({ error: "Invalid payload" }), {
      status: 400,
      headers: { "content-type": "application/json" },
    });
  }

  await getDb().delete(orders).where(eq(orders.id, body.siteOrderId));

  return new Response(JSON.stringify({ ok: true }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

// Lets POS's Stock page search this site's real catalog when a staff member
// links a POS product to its website counterpart, instead of needing someone
// to look the id up by hand. Same auth/boundary approach as handleStockSync.
async function handleProductSearch(request: Request): Promise<Response> {
  const secret = (env as { STOCK_SYNC_SECRET?: string }).STOCK_SYNC_SECRET;
  const auth = request.headers.get("authorization");
  if (!bearerMatches(auth, secret)) {
    return new Response(JSON.stringify({ error: "Unauthorized" }), {
      status: 401,
      headers: { "content-type": "application/json" },
    });
  }

  const url = new URL(request.url);
  const q = url.searchParams.get("q")?.trim() ?? "";
  if (!q) {
    return new Response(JSON.stringify({ results: [] }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }

  const rows = await getDb()
    .select({ id: products.id, title: products.title, stock: products.stock, type: products.type })
    .from(products)
    .where(like(products.title, `%${q}%`))
    .limit(10);

  return new Response(JSON.stringify({ results: rows }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

// ---- Products API ----------------------------------------------------------
// GET    /api/products                                -> published products
//                                    (raw stored values, no live-promotion
//                                    discount). ?status=all with a valid token
//                                    also returns drafts.
// GET    /api/products/:idOrSlug                      -> one product by UUID or title slug
// POST   /api/products                                -> create a product          (token required)
// PATCH  /api/products/:id                            -> partial update            (token required)
// PUT    /api/products/:id                            -> alias of PATCH             (token required)
// DELETE /api/products/:id                            -> delete (cascades vars/images/tabs) (token)
// PATCH  /api/products/:id/variations/:variationId    -> partial update of one
//                                    variation's own price/stock/weight/etc.
//                                    (token required) -- the plain product
//                                    PATCH/PUT above never touches child
//                                    variation rows, so a "variable" product's
//                                    sizes need this dedicated sub-route.
// PUT    /api/products/:id/variations/:variationId    -> alias of the above
// DELETE /api/products/:id/variations/:variationId    -> remove one variation
//                                    (token required) -- leaves the parent
//                                    product and its other sizes untouched.
//
// Writes need `Authorization: Bearer <PRODUCTS_API_TOKEN>` (wrangler secret).
// GET is CORS-open so another site can fetch it straight from the browser;
// writes should come from a server that can hold the token.
const API_CORS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, PATCH, PUT, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization",
  "Access-Control-Max-Age": "86400",
};

const apiSlug = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function apiJson(body: unknown, status = 200, cache = "no-store"): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": cache,
      ...API_CORS,
    },
  });
}

function apiTokenOk(request: Request): boolean {
  return bearerMatches(request.headers.get("authorization"), env.PRODUCTS_API_TOKEN);
}

type ApiProductRow = typeof products.$inferSelect;

function shapeApiProduct(
  p: ApiProductRow,
  variations: (typeof product_variations.$inferSelect)[],
  images: (typeof product_images.$inferSelect)[],
  tabs: (typeof product_tabs.$inferSelect)[],
) {
  return {
    id: p.id,
    slug: apiSlug(p.title),
    title: p.title,
    description: p.description,
    status: p.status,
    type: p.type,
    price: p.price,
    sale_price: p.sale_price,
    category_id: p.category_id,
    stock: p.stock,
    image_url: p.image_url,
    badge: p.badge,
    rating: p.rating,
    weight: p.weight,
    pcs: p.pcs,
    featured: p.featured,
    pre_order: p.pre_order,
    promotion_id: p.promotion_id,
    video_url: p.video_url,
    sort_order: p.sort_order,
    created_at: p.created_at,
    updated_at: p.updated_at,
    variations: variations
      .filter((v) => v.product_id === p.id)
      .map((v) => ({
        id: v.id,
        weight: v.weight,
        flavor: v.flavor,
        price: v.price,
        sale_price: v.sale_price,
        image_url: v.image_url,
        stock: v.stock,
        pcs: v.pcs,
      })),
    images: images.filter((i) => i.product_id === p.id).map((i) => i.url),
    tabs: tabs.filter((t) => t.product_id === p.id).map((t) => ({ title: t.title, body: t.body })),
  };
}

// Optional `variations[]` / `images[]` on POST /api/products -- lets a caller
// recreate a variable product together with its sizes in one request (POS's
// "move product to another business" does this). Rows with no usable label/url
// are skipped; inserted one at a time to stay under D1's bound-parameter limit.
async function insertCreateChildren(
  db: ReturnType<typeof getDb>,
  productId: string,
  body: unknown,
): Promise<void> {
  const b = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
  const num = (x: unknown): number | null => {
    if (x === null || x === undefined || x === "") return null;
    const n = Number(x);
    return Number.isFinite(n) ? n : null;
  };
  const int = (x: unknown): number | null => {
    const n = num(x);
    return n === null ? null : Math.trunc(n);
  };
  if (Array.isArray(b.variations)) {
    for (const [i, raw] of b.variations.entries()) {
      const v = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
      const weight = typeof v.weight === "string" ? v.weight.trim() : "";
      if (!weight) continue;
      await db.insert(product_variations).values({
        product_id: productId,
        weight,
        flavor: typeof v.flavor === "string" && v.flavor.trim() ? v.flavor.trim() : null,
        price: num(v.price) ?? 0,
        sale_price: num(v.sale_price),
        image_url: typeof v.image_url === "string" && v.image_url ? v.image_url : null,
        stock: int(v.stock),
        pcs: int(v.pcs),
        sort_order: i,
      });
    }
  }
  if (Array.isArray(b.images)) {
    for (const [i, url] of b.images.entries()) {
      if (typeof url !== "string" || !url.trim()) continue;
      await db.insert(product_images).values({ product_id: productId, url: url.trim(), sort_order: i });
    }
  }
}

// D1 caps the number of bound parameters per statement, so passing every
// product id to a single inArray(...) 500s once the catalog grows large
// enough (this bit bosbapremiumfoods.com's status=all endpoint past ~100
// products, same D1-backed fork). Batch the lookup instead.
const CHILD_LOOKUP_BATCH_SIZE = 50;

function chunk<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

async function withChildren(rows: ApiProductRow[]) {
  const ids = rows.map((r) => r.id);
  if (ids.length === 0) return rows.map((p) => shapeApiProduct(p, [], [], []));
  const db = getDb();
  const batches = chunk(ids, CHILD_LOOKUP_BATCH_SIZE);
  const vs: (typeof product_variations.$inferSelect)[] = [];
  const ims: (typeof product_images.$inferSelect)[] = [];
  const tbs: (typeof product_tabs.$inferSelect)[] = [];
  for (const batch of batches) {
    const [vsPart, imsPart, tbsPart] = await Promise.all([
      db
        .select()
        .from(product_variations)
        .where(inArray(product_variations.product_id, batch))
        .orderBy(asc(product_variations.sort_order)),
      db
        .select()
        .from(product_images)
        .where(inArray(product_images.product_id, batch))
        .orderBy(asc(product_images.sort_order)),
      db
        .select()
        .from(product_tabs)
        .where(inArray(product_tabs.product_id, batch))
        .orderBy(asc(product_tabs.sort_order)),
    ]);
    vs.push(...vsPart);
    ims.push(...imsPart);
    tbs.push(...tbsPart);
  }
  return rows.map((p) => shapeApiProduct(p, vs, ims, tbs));
}

type ProductWrite = Partial<{
  title: string;
  description: string | null;
  price: number;
  sale_price: number | null;
  category_id: string | null;
  stock: number | null;
  status: string;
  image_url: string | null;
  badge: string | null;
  rating: number | null;
  weight: string | null;
  pcs: number | null;
  type: string;
  featured: boolean;
  pre_order: boolean;
  promotion_id: string | null;
  video_url: string | null;
}>;

// Coerce/validate an incoming JSON body into a column-shaped patch. Only keys
// actually present in `body` end up in the result, so PATCH stays partial.
function coerceProductWrite(body: unknown): { value: ProductWrite } | { error: string } {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return { error: "Body must be a JSON object" };
  }
  const b = body as Record<string, unknown>;
  const out: ProductWrite = {};
  const strOrNull = (v: unknown) => (v == null || v === "" ? null : String(v));
  const numOrNull = (v: unknown) => {
    if (v == null || v === "") return null;
    const n = Number(v);
    return Number.isFinite(n) ? n : NaN;
  };

  if ("title" in b) {
    const t = String(b.title ?? "").trim();
    if (!t) return { error: "title cannot be empty" };
    out.title = t;
  }
  if ("description" in b) out.description = strOrNull(b.description);
  if ("category_id" in b) out.category_id = strOrNull(b.category_id);
  if ("image_url" in b) out.image_url = strOrNull(b.image_url);
  if ("badge" in b) out.badge = strOrNull(b.badge);
  if ("weight" in b) out.weight = strOrNull(b.weight);
  if ("promotion_id" in b) out.promotion_id = strOrNull(b.promotion_id);
  if ("video_url" in b) out.video_url = strOrNull(b.video_url);

  for (const key of ["price", "sale_price", "stock", "rating", "pcs"] as const) {
    if (key in b) {
      const n = numOrNull(b[key]);
      if (Number.isNaN(n)) return { error: `${key} must be a number` };
      if (key === "price") out.price = n ?? 0;
      else out[key] = n;
    }
  }
  if ("status" in b) {
    const s = String(b.status);
    if (s !== "published" && s !== "draft")
      return { error: 'status must be "published" or "draft"' };
    out.status = s;
  }
  if ("type" in b) {
    const t = String(b.type);
    if (t !== "simple" && t !== "variable") return { error: 'type must be "simple" or "variable"' };
    out.type = t;
  }
  if ("featured" in b) out.featured = b.featured === true || b.featured === "true";
  if ("pre_order" in b) out.pre_order = b.pre_order === true || b.pre_order === "true";
  return { value: out };
}

type VariationWrite = Partial<{
  weight: string;
  flavor: string | null;
  price: number;
  sale_price: number | null;
  image_url: string | null;
  stock: number | null;
  pcs: number | null;
}>;

// Same coerce-a-partial-patch shape as coerceProductWrite, for one variation
// row instead of the parent product.
function coerceVariationWrite(body: unknown): { value: VariationWrite } | { error: string } {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return { error: "Body must be a JSON object" };
  }
  const b = body as Record<string, unknown>;
  const out: VariationWrite = {};
  const strOrNull = (v: unknown) => (v == null || v === "" ? null : String(v));
  const numOrNull = (v: unknown) => {
    if (v == null || v === "") return null;
    const n = Number(v);
    return Number.isFinite(n) ? n : NaN;
  };

  if ("weight" in b) {
    const w = String(b.weight ?? "").trim();
    if (!w) return { error: "weight cannot be empty" };
    out.weight = w;
  }
  if ("flavor" in b) out.flavor = strOrNull(b.flavor);
  if ("image_url" in b) out.image_url = strOrNull(b.image_url);

  for (const key of ["price", "sale_price", "stock", "pcs"] as const) {
    if (key in b) {
      const n = numOrNull(b[key]);
      if (Number.isNaN(n)) return { error: `${key} must be a number` };
      if (key === "price") out.price = n ?? 0;
      else out[key] = n;
    }
  }
  return { value: out };
}

// PATCH/PUT /api/products/:productIdOrSlug/variations/:variationId -- the one
// write path for a "variable" product's own size/flavor row. Split out of
// handleProductsApi (rather than folded into its PATCH/PUT branch) since it
// targets a child table keyed by its own id, not the products row.
async function handleVariationApi(
  request: Request,
  productIdOrSlug: string,
  variationId: string,
): Promise<Response> {
  const method = request.method.toUpperCase();
  if (method !== "PATCH" && method !== "PUT" && method !== "DELETE") {
    return apiJson({ error: "Method not allowed" }, 405);
  }
  if (!apiTokenOk(request)) {
    return apiJson(
      { error: "Unauthorized — send Authorization: Bearer <PRODUCTS_API_TOKEN>" },
      401,
    );
  }

  const db = getDb();
  const target = UUID_RE.test(productIdOrSlug)
    ? (await db.select().from(products).where(eq(products.id, productIdOrSlug)))[0]
    : (await db.select().from(products)).find((p) => apiSlug(p.title) === productIdOrSlug);
  if (!target) return apiJson({ error: "Product not found" }, 404);

  const [variation] = await db
    .select()
    .from(product_variations)
    .where(
      and(eq(product_variations.id, variationId), eq(product_variations.product_id, target.id)),
    );
  if (!variation) return apiJson({ error: "Variation not found on this product" }, 404);

  // DELETE /api/products/:id/variations/:variationId -- drop one size/flavor
  // row without touching the parent product or its other variations. (Deleting
  // the whole product is the plain DELETE /api/products/:id above.)
  if (method === "DELETE") {
    await db.delete(product_variations).where(eq(product_variations.id, variationId));
    // Bump the parent's own updated_at so POS's catalog poll (which diffs on
    // this field) notices the change -- same reason as the PATCH branch below.
    await db
      .update(products)
      .set({ updated_at: new Date().toISOString() })
      .where(eq(products.id, target.id));
    return apiJson({ ok: true, deleted: variationId });
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return apiJson({ error: "Invalid JSON body" }, 400);
  }
  const parsed = coerceVariationWrite(body);
  if ("error" in parsed) return apiJson({ error: parsed.error }, 422);
  if (Object.keys(parsed.value).length === 0) {
    return apiJson({ error: "No writable fields in body" }, 422);
  }

  await db
    .update(product_variations)
    .set(parsed.value)
    .where(eq(product_variations.id, variationId));
  // Variations of one stock group (same flavor / ml-L size) share a count, so a
  // stock change applies to the whole group; then refresh the product rollup.
  if ("stock" in parsed.value) {
    const all = await db
      .select()
      .from(product_variations)
      .where(eq(product_variations.product_id, target.id));
    const edited = all.find((v) => v.id === variationId);
    if (edited) {
      const key = stockGroupKey(edited);
      const mates = all.filter((v) => stockGroupKey(v) === key);
      await db
        .update(product_variations)
        .set({ stock: edited.stock })
        .where(inArray(product_variations.id, mates.map((v) => v.id)));
      await db
        .update(products)
        .set({
          stock: stockRollup(
            all.map((v) => (stockGroupKey(v) === key ? { ...v, stock: edited.stock } : v)),
          ),
        })
        .where(eq(products.id, target.id));
    }
  }
  // Bump the parent's own updated_at too -- POS's catalog poll diffs on this
  // field, so a variation-only change would otherwise go unnoticed until
  // something else touched the parent row.
  await db
    .update(products)
    .set({ updated_at: new Date().toISOString() })
    .where(eq(products.id, target.id));

  const [row] = await db.select().from(products).where(eq(products.id, target.id));
  const [shaped] = await withChildren([row]);
  return apiJson({ product: shaped });
}

async function handleProductsApi(request: Request): Promise<Response> {
  const url = new URL(request.url);
  const rest = decodeURIComponent(
    url.pathname.replace(/^\/api\/products\/?/, "").replace(/\/+$/, ""),
  );

  const variationMatch = rest.match(/^(.+)\/variations\/([^/]+)$/);
  if (variationMatch) {
    return handleVariationApi(request, variationMatch[1], variationMatch[2]);
  }

  const db = getDb();
  const method = request.method.toUpperCase();

  const findTarget = async (): Promise<ApiProductRow | undefined> => {
    if (!rest) return undefined;
    if (UUID_RE.test(rest)) {
      const [row] = await db.select().from(products).where(eq(products.id, rest));
      return row;
    }
    const all = await db.select().from(products);
    return all.find((p) => apiSlug(p.title) === rest);
  };

  // ---- reads ----
  if (method === "GET") {
    const wantAll =
      (url.searchParams.get("status") === "all" || url.searchParams.get("all") === "true") &&
      apiTokenOk(request);
    if (rest) {
      const target = await findTarget();
      if (!target) return apiJson({ error: "Product not found" }, 404);
      const [shaped] = await withChildren([target]);
      return apiJson({ product: shaped }, 200, "public, max-age=300");
    }
    const rows = wantAll
      ? await db.select().from(products).orderBy(asc(products.sort_order), asc(products.title))
      : await db
          .select()
          .from(products)
          .where(eq(products.status, "published"))
          .orderBy(asc(products.sort_order), asc(products.title));
    const shaped = await withChildren(rows);
    return apiJson({ count: shaped.length, products: shaped }, 200, "public, max-age=300");
  }

  // ---- writes (token required) ----
  if (!apiTokenOk(request)) {
    return apiJson(
      { error: "Unauthorized — send Authorization: Bearer <PRODUCTS_API_TOKEN>" },
      401,
    );
  }

  let body: unknown = undefined;
  if (method === "POST" || method === "PATCH" || method === "PUT") {
    try {
      body = await request.json();
    } catch {
      return apiJson({ error: "Invalid JSON body" }, 400);
    }
  }

  if (method === "POST") {
    if (rest) return apiJson({ error: "POST to /api/products (no id)" }, 400);
    const parsed = coerceProductWrite(body);
    if ("error" in parsed) return apiJson({ error: parsed.error }, 422);
    if (!parsed.value.title) return apiJson({ error: "title is required" }, 422);
    const now = new Date().toISOString();
    const insert = {
      title: parsed.value.title,
      description: parsed.value.description ?? null,
      price: parsed.value.price ?? 0,
      sale_price: parsed.value.sale_price ?? null,
      category_id: parsed.value.category_id ?? null,
      stock: parsed.value.stock ?? null,
      status: parsed.value.status ?? "draft",
      image_url: parsed.value.image_url ?? null,
      badge: parsed.value.badge ?? null,
      rating: parsed.value.rating ?? null,
      weight: parsed.value.weight ?? null,
      pcs: parsed.value.pcs ?? null,
      type: parsed.value.type ?? "simple",
      featured: parsed.value.featured ?? false,
      pre_order: parsed.value.pre_order ?? false,
      promotion_id: parsed.value.promotion_id ?? null,
      video_url: parsed.value.video_url ?? null,
      created_at: now,
      updated_at: now,
    };
    const [row] = await db.insert(products).values(insert).returning();
    await insertCreateChildren(db, row.id, body);
    const [shaped] = await withChildren([row]);
    return apiJson({ product: shaped }, 201);
  }

  if (method === "PATCH" || method === "PUT") {
    const target = await findTarget();
    if (!target) return apiJson({ error: "Product not found" }, 404);
    const parsed = coerceProductWrite(body);
    if ("error" in parsed) return apiJson({ error: parsed.error }, 422);
    if (Object.keys(parsed.value).length === 0) {
      return apiJson({ error: "No writable fields in body" }, 422);
    }
    await db
      .update(products)
      .set({ ...parsed.value, updated_at: new Date().toISOString() })
      .where(eq(products.id, target.id));
    const [row] = await db.select().from(products).where(eq(products.id, target.id));
    const [shaped] = await withChildren([row]);
    return apiJson({ product: shaped });
  }

  if (method === "DELETE") {
    const target = await findTarget();
    if (!target) return apiJson({ error: "Product not found" }, 404);
    await db.delete(product_variations).where(eq(product_variations.product_id, target.id));
    await db.delete(product_images).where(eq(product_images.product_id, target.id));
    await db.delete(product_tabs).where(eq(product_tabs.product_id, target.id));
    await db.delete(products).where(eq(products.id, target.id));
    return apiJson({ ok: true, deleted: target.id });
  }

  return apiJson({ error: "Method not allowed" }, 405);
}

// ---- Categories API ---------------------------------------------------------
// GET  /api/categories -> all categories, flat list. Read-only, no auth
//                         required -- same as the plain GET /api/products route
//                         above (public, CORS-open) -- so an external POS app
//                         can pull the live category list.
// POST /api/categories -> create a category (token required, same
//                         Authorization: Bearer <PRODUCTS_API_TOKEN> as the
//                         products API above). Body = { name, slug?, parent_id?,
//                         image_url? } -- `slug` is derived from `name` via
//                         apiSlug when omitted.
async function handleCategoriesApi(request: Request): Promise<Response> {
  const method = request.method.toUpperCase();

  if (method === "GET") {
    const rows = await getDb()
      .select({
        id: categories.id,
        name: categories.name,
        slug: categories.slug,
        parent_id: categories.parent_id,
        image_url: categories.image_url,
      })
      .from(categories)
      .orderBy(asc(categories.created_at));
    return apiJson({ count: rows.length, categories: rows }, 200, "public, max-age=300");
  }

  if (method === "POST") {
    if (!apiTokenOk(request)) {
      return apiJson(
        { error: "Unauthorized — send Authorization: Bearer <PRODUCTS_API_TOKEN>" },
        401,
      );
    }
    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return apiJson({ error: "Invalid JSON body" }, 400);
    }
    if (!body || typeof body !== "object") {
      return apiJson({ error: "Body must be a JSON object" }, 400);
    }
    const input = body as Record<string, unknown>;
    const name = typeof input.name === "string" ? input.name.trim() : "";
    if (!name) return apiJson({ error: "name is required" }, 422);
    const rawSlug = typeof input.slug === "string" ? input.slug.trim() : "";
    const slug = apiSlug(rawSlug || name);
    if (!slug) return apiJson({ error: "Could not derive a slug from name" }, 422);
    const parent_id = typeof input.parent_id === "string" ? input.parent_id : null;
    const image_url = typeof input.image_url === "string" ? input.image_url : null;

    const dupe = await getDb()
      .select({ id: categories.id })
      .from(categories)
      .where(eq(categories.slug, slug));
    if (dupe.length > 0) {
      return apiJson({ error: `A category with slug "${slug}" already exists` }, 409);
    }

    const [row] = await getDb()
      .insert(categories)
      .values({ name, slug, parent_id, image_url })
      .returning({
        id: categories.id,
        name: categories.name,
        slug: categories.slug,
        parent_id: categories.parent_id,
        image_url: categories.image_url,
      });
    return apiJson({ categories: row }, 201);
  }

  return apiJson({ error: "Method not allowed" }, 405);
}

function brandedErrorResponse(): Response {
  return new Response(renderErrorPage(), {
    status: 500,
    headers: { "content-type": "text/html; charset=utf-8" },
  });
}

function isCatastrophicSsrErrorBody(body: string, responseStatus: number): boolean {
  let payload: unknown;
  try {
    payload = JSON.parse(body);
  } catch {
    return false;
  }

  if (!payload || Array.isArray(payload) || typeof payload !== "object") {
    return false;
  }

  const fields = payload as Record<string, unknown>;
  const expectedKeys = new Set(["message", "status", "unhandled"]);
  if (!Object.keys(fields).every((key) => expectedKeys.has(key))) {
    return false;
  }

  return (
    fields.unhandled === true &&
    fields.message === "HTTPError" &&
    (fields.status === undefined || fields.status === responseStatus)
  );
}

// h3 swallows in-handler throws into a normal 500 Response with body
// {"unhandled":true,"message":"HTTPError"} — try/catch alone never fires for those.
async function normalizeCatastrophicSsrResponse(response: Response): Promise<Response> {
  if (response.status < 500) return response;
  const contentType = response.headers.get("content-type") ?? "";
  if (!contentType.includes("application/json")) return response;

  const body = await response.clone().text();
  if (!isCatastrophicSsrErrorBody(body, response.status)) {
    return response;
  }

  console.error(consumeLastCapturedError() ?? new Error(`h3 swallowed SSR error: ${body}`));
  return brandedErrorResponse();
}

export default {
  async fetch(request: Request, env: unknown, ctx: unknown) {
    // Canonical host: redirect www → apex so the auth session cookie lives on a
    // single host (BETTER_AUTH_URL is the non-www origin). Without this, signing in
    // on www sets the cookie on the apex and the user appears logged out on www.
    const url = new URL(request.url);
    if (url.hostname === "www.bosbadrinksnack.com") {
      url.hostname = "bosbadrinksnack.com";
      return withSecurityHeaders(Response.redirect(url.toString(), 301));
    }

    if (url.pathname === "/api/stock-sync" && request.method === "POST") {
      try {
        return withSecurityHeaders(await handleStockSync(request));
      } catch (error) {
        console.error(error);
        return withSecurityHeaders(
          new Response(JSON.stringify({ error: "Internal error" }), {
            status: 500,
            headers: { "content-type": "application/json" },
          }),
        );
      }
    }

    if (url.pathname === "/api/pos-order-status" && request.method === "POST") {
      try {
        return withSecurityHeaders(await handlePosOrderStatus(request));
      } catch (error) {
        console.error(error);
        return withSecurityHeaders(
          new Response(JSON.stringify({ error: "Internal error" }), {
            status: 500,
            headers: { "content-type": "application/json" },
          }),
        );
      }
    }

    if (url.pathname === "/api/pos-order-delete" && request.method === "POST") {
      try {
        return withSecurityHeaders(await handlePosOrderDelete(request));
      } catch (error) {
        console.error(error);
        return withSecurityHeaders(
          new Response(JSON.stringify({ error: "Internal error" }), {
            status: 500,
            headers: { "content-type": "application/json" },
          }),
        );
      }
    }

    if (url.pathname === "/api/product-search" && request.method === "GET") {
      try {
        return withSecurityHeaders(await handleProductSearch(request));
      } catch (error) {
        console.error(error);
        return withSecurityHeaders(
          new Response(JSON.stringify({ error: "Internal error" }), {
            status: 500,
            headers: { "content-type": "application/json" },
          }),
        );
      }
    }

    if (url.pathname === "/api/products" || url.pathname.startsWith("/api/products/")) {
      if (request.method === "OPTIONS") {
        return new Response(null, { status: 204, headers: API_CORS });
      }
      try {
        return withSecurityHeaders(await handleProductsApi(request));
      } catch (error) {
        console.error(error);
        return withSecurityHeaders(
          new Response(JSON.stringify({ error: "Internal error" }), {
            status: 500,
            headers: { "content-type": "application/json", ...API_CORS },
          }),
        );
      }
    }

    if (url.pathname === "/api/categories") {
      if (request.method === "OPTIONS") {
        return new Response(null, { status: 204, headers: API_CORS });
      }
      try {
        return withSecurityHeaders(await handleCategoriesApi(request));
      } catch (error) {
        console.error(error);
        return withSecurityHeaders(
          new Response(JSON.stringify({ error: "Internal error" }), {
            status: 500,
            headers: { "content-type": "application/json", ...API_CORS },
          }),
        );
      }
    }

    try {
      const handler = await getServerEntry();
      const response = await handler.fetch(request, env, ctx);
      return withSecurityHeaders(await normalizeCatastrophicSsrResponse(response));
    } catch (error) {
      console.error(error);
      return withSecurityHeaders(brandedErrorResponse());
    }
  },

  // Email Routing: customer replies to the sales mailbox (see wrangler docs /
  // README note) are stored on their order for the admin Orders chat.
  async email(message: InboundEmail, workerEnv: { SALES_FORWARD_TO?: string }) {
    await handleInboundEmail(message, workerEnv.SALES_FORWARD_TO?.trim() || undefined);
  },

  // Cron Trigger (see wrangler.jsonc's `triggers.crons`, hourly on the hour)
  // for the admin Social feature: publishes every queued product post to each
  // configured platform. See src/data/social.ts's publishQueuedSocialPosts.
  async scheduled(
    _controller: unknown,
    _env: unknown,
    ctx: { waitUntil(p: Promise<unknown>): void },
  ) {
    ctx.waitUntil(
      publishQueuedSocialPosts().catch((error) => {
        console.error("publishQueuedSocialPosts failed", error);
      }),
    );
  },
};
