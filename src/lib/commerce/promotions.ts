import type { Product, Promotion, PromotionKind } from "@/types";

// Loose shape so raw DB rows (whose `kind` is a plain string) pass without
// casting — the helpers only read timing + discount.
type PromoTiming = Pick<Promotion, "active" | "starts_at" | "ends_at" | "discount_pct">;

// A promotion is "live" when it's active and today falls within its date
// window. Bounds are inclusive: starts_at counts from the start of that day,
// ends_at through the end of that day. Null bound = open-ended on that side.
export function isPromoLive(p: PromoTiming | null | undefined, now: number = Date.now()): boolean {
  if (!p || !p.active) return false;
  if (p.starts_at && now < Date.parse(`${p.starts_at}T00:00:00`)) return false;
  if (p.ends_at && now > Date.parse(`${p.ends_at}T23:59:59`)) return false;
  return true;
}

// The fraction of the price a customer pays under this promotion (1 = no
// change). Only live promotions with a positive discount move the price.
export function promoFactor(p: PromoTiming | null | undefined, now?: number): number {
  if (!isPromoLive(p, now) || !p!.discount_pct) return 1;
  return Math.max(0, 1 - p!.discount_pct / 100);
}

// Apply a promotion to a base price, rounded to cents.
export function applyPromo(base: number, p: PromoTiming | null | undefined, now?: number): number {
  return Math.round(base * promoFactor(p, now) * 100) / 100;
}

// Sections for the storefront offer rows: one per promotion that has products.
// When no promotion has any, fall back to a single "Limited Time" row of products
// that carry their own sale price, so the page still shows offer products without
// anyone having to set up a promotion in the admin first.
export function buildOfferSections(
  promotions: Promotion[],
  products: Product[],
): { promo: Promotion; items: Product[] }[] {
  // Sold-out products are left out of offer rows (same rule as ProductCard's
  // "Sold out" badge: stock 0 and not a pre-order). A section whose products are
  // all sold out disappears, and the row refills from the remaining stock.
  const available = products.filter((p) => !(p.stock === 0 && !p.pre_order));
  const sections = promotions
    .map((promo) => ({ promo, items: available.filter((p) => p.promotion_id === promo.id) }))
    .filter((s) => s.items.length > 0);
  if (sections.length > 0) return sections;
  // The fallback is only for stores with no offers set up; if the admin's offers
  // exist but are sold out, show nothing rather than unrelated sale items.
  if (products.some((p) => p.promotion_id && promotions.some((x) => x.id === p.promotion_id))) {
    return [];
  }

  const onSale = available.filter((p) => p.sale_price != null && p.sale_price < p.price);
  if (onSale.length === 0) return [];
  return [
    {
      promo: {
        id: "on-sale",
        name: "Limited Time",
        kind: "limited",
        description: null,
        discount_pct: null,
        starts_at: null,
        ends_at: null,
        active: true,
        sort_order: 0,
        created_at: "",
      },
      items: onSale,
    },
  ];
}

export const KIND_LABEL: Record<PromotionKind, string> = {
  limited: "Limited Offer",
  seasonal: "Seasonal Offer",
  special: "Special Offer",
};
