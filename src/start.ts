import { createStart, createMiddleware, createCsrfMiddleware } from "@tanstack/react-start";
import { getRequest } from "@tanstack/react-start/server";
import { env } from "cloudflare:workers";
import { eq } from "drizzle-orm";

import { renderErrorPage } from "./lib/error-page";
import { getAuth } from "./lib/auth";
import { getDb } from "./db";
import { products, product_variations, categories, social_posts } from "./db/schema";
import { slugify } from "./lib/utils";
import { absoluteMediaUrl } from "./lib/integrations/social/shared";
import { padForTiktok } from "./lib/integrations/social/tiktok-image.server";
import { productFromPrice, groupVariations } from "./lib/commerce/variants";
import { metaDescription, metaAvailability, metaRetailerId } from "./lib/meta-catalog";
import { buildGoogleShoppingFeedXml } from "./lib/google-shopping-feed.server";

const SITE = "https://bosbadrinksnack.com";

// Security response headers on every response. Outermost in the chain so it
// stamps SSR pages, API, media, sitemap — whatever flows back through next().
//   HSTS         — force HTTPS for a year (Cloudflare already serves HTTPS).
//   nosniff      — stop browsers MIME-sniffing responses into executable types.
//   frame SAMEORIGIN — block other sites from iframing us (clickjacking).
//   Referrer-Policy — don't leak full URLs to other origins.
const securityHeadersMiddleware = createMiddleware().server(async ({ next }) => {
  const result = await next();
  try {
    const h = result.response.headers;
    h.set("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
    h.set("X-Content-Type-Options", "nosniff");
    h.set("X-Frame-Options", "SAMEORIGIN");
    h.set("Referrer-Policy", "strict-origin-when-cross-origin");
  } catch {
    // A few responses carry immutable headers — skip them rather than 500.
  }
  return result;
});

const errorMiddleware = createMiddleware().server(async ({ next }) => {
  try {
    return await next();
  } catch (error) {
    if (error != null && typeof error === "object" && "statusCode" in error) {
      throw error;
    }
    console.error(error);
    return new Response(renderErrorPage(), {
      status: 500,
      headers: { "content-type": "text/html; charset=utf-8" },
    });
  }
});

// better-auth owns every /api/auth/* route; short-circuit those to its handler.
const authMiddleware = createMiddleware().server(async ({ next }) => {
  const request = getRequest();
  if (new URL(request.url).pathname.startsWith("/api/auth")) {
    return getAuth().handler(request);
  }
  return next();
});

// Serve uploaded media stored as BLOBs in D1, same-origin under /media/<key>.
const mediaMiddleware = createMiddleware().server(async ({ next }) => {
  const request = getRequest();
  const { pathname } = new URL(request.url);
  if (!pathname.startsWith("/media/")) return next();

  const key = decodeURIComponent(pathname.slice("/media/".length));
  // A past bulk-insert wrote these rows as SQL text literals instead of bound
  // blob params, so many `data` values now have TEXT storage class: any byte
  // that isn't valid UTF-8 already got mangled into U+FFFD before it ever
  // reached SQLite. Selecting `data` directly (via Drizzle or the raw D1
  // binding) re-decodes that stored text as UTF-8 and mangles it a second
  // time. `hex(data)` operates on the raw stored bytes and survives intact,
  // so pull the blob through that instead and decode the hex back to bytes.
  const row = await env.DB.prepare("SELECT hex(data) AS hex, content_type FROM media WHERE key = ?")
    .bind(key)
    .first<{ hex: string | null; content_type: string | null }>();
  if (!row?.hex) {
    // Local dev never has media BLOBs synced down (db-sync.mjs deliberately
    // skips them) — fall back to the real site so synced products still
    // show their real images instead of broken thumbnails.
    if (import.meta.env.DEV) return Response.redirect(`${SITE}${pathname}`, 302);
    return new Response("Not found", { status: 404 });
  }

  const bytes = new Uint8Array(row.hex.length / 2);
  for (let i = 0; i < bytes.length; i++) bytes[i] = parseInt(row.hex.slice(i * 2, i * 2 + 2), 16);

  return new Response(bytes, {
    headers: {
      "content-type": row.content_type ?? "application/octet-stream",
      "cache-control": "public, max-age=31536000, immutable",
      // Belt-and-suspenders beyond upload-time validation: even if a scripted
      // file somehow ended up stored (e.g. from data uploaded before this
      // check existed), `sandbox` strips script execution/forms/popups from
      // the response if it's ever opened directly or framed. <img> rendering
      // elsewhere on the site is unaffected — this only governs responses
      // loaded as their own browsing context.
      "content-security-policy": "sandbox",
    },
  });
});

// Serves a TikTok-safe (1080x1920, letterboxed) version of a queued social
// post's photo. TikTok's photo Direct Post rejects square/landscape product
// shots with "picture_size_check_failed" when pulled as-is, so tiktokPublish
// (src/lib/integrations/social/tiktok.ts) points TikTok's PULL_FROM_URL at
// this instead of the raw product image. Keyed by post id rather than an
// arbitrary source URL so this can't double as an open image proxy -- it only
// ever serves an image an authenticated admin already queued.
const tiktokImageMiddleware = createMiddleware().server(async ({ next }) => {
  const request = getRequest();
  const { pathname, searchParams } = new URL(request.url);
  if (pathname !== "/api/social/tiktok-image") return next();

  const postId = searchParams.get("post");
  if (!postId) return new Response("Missing post", { status: 400 });

  const [post] = await getDb()
    .select({ image_url: social_posts.image_url })
    .from(social_posts)
    .where(eq(social_posts.id, postId));
  if (!post?.image_url) return new Response("Not found", { status: 404 });

  const source = await fetch(absoluteMediaUrl(post.image_url));
  if (!source.ok) return new Response("Source image unavailable", { status: 502 });

  const jpeg = padForTiktok(new Uint8Array(await source.arrayBuffer()));
  return new Response(jpeg.slice().buffer, {
    headers: { "content-type": "image/jpeg", "cache-control": "public, max-age=3600" },
  });
});

// Digital Asset Links — proves the Play Store TWA app owns this domain so the
// app runs fullscreen with no browser URL bar. The app's signing-key SHA-256
// fingerprint(s) come from Play App Signing; set them as the comma-separated
// ANDROID_CERT_SHA256 Worker var (no code change needed). Until set, this serves
// an empty list, which is harmless.
const ANDROID_PACKAGE = "com.bosbadrinksnack.twa";
const assetlinksMiddleware = createMiddleware().server(async ({ next }) => {
  const request = getRequest();
  if (new URL(request.url).pathname !== "/.well-known/assetlinks.json") return next();

  const fingerprints = (env.ANDROID_CERT_SHA256 ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

  const body = fingerprints.length
    ? [
        {
          relation: ["delegate_permission/common.handle_all_urls"],
          target: {
            namespace: "android_app",
            package_name: ANDROID_PACKAGE,
            sha256_cert_fingerprints: fingerprints,
          },
        },
      ]
    : [];

  return new Response(JSON.stringify(body), {
    headers: {
      "content-type": "application/json",
      "cache-control": "public, max-age=3600",
    },
  });
});

// Scheduled product feed for Meta/Google Commerce Manager — lists every
// published product directly from the DB so the whole catalog shows up as
// soon as the feed is fetched, instead of depending on the Pixel ever
// seeing a page view for each individual product (see lib/integrations/meta-pixel.ts).
// Mirrors BOSBA Premium Foods' start.ts productFeedMiddleware.
// Columns follow Meta's catalog feed spec: https://www.facebook.com/business/help/120325381656392
const csvField = (v: string) => `"${v.replace(/"/g, '""')}"`;
const FEED_HEADER = [
  "id",
  "title",
  "description",
  "availability",
  "condition",
  "price",
  "link",
  "image_link",
  "brand",
];

const productFeedMiddleware = createMiddleware().server(async ({ next }) => {
  const request = getRequest();
  if (new URL(request.url).pathname !== "/product-feed.csv") return next();

  const db = getDb();
  const [prods, variations] = await Promise.all([
    db.select().from(products).where(eq(products.status, "published")),
    db.select().from(product_variations),
  ]);
  const variationsByProduct = groupVariations(variations);

  const rows = prods.flatMap((p) => {
    const price = productFromPrice(p, variationsByProduct.get(p.id) ?? []);
    // No valid price yet (e.g. a variable product with no priced variations)
    // — Meta requires a real price on every row, so skip it rather than
    // submit a false $0.00.
    if (price <= 0) return [];
    if (!p.image_url) return []; // image_link is also required
    return [
      [
        metaRetailerId(p),
        p.title,
        metaDescription(p),
        metaAvailability(p),
        "new",
        `${price.toFixed(2)} USD`,
        `${SITE}/product/${slugify(p.title) || p.id}`,
        absoluteMediaUrl(p.image_url),
        "BOSBA Drink&Snack",
      ],
    ];
  });

  const csv = [FEED_HEADER, ...rows].map((row) => row.map(csvField).join(",")).join("\n");

  return new Response(csv, {
    headers: {
      "content-type": "text/csv; charset=utf-8",
      "cache-control": "public, max-age=1800",
    },
  });
});

// Google Merchant Center scheduled-fetch source (Data sources -> Add product
// source -> Scheduled fetch -> this URL, daily). Public and unauthenticated,
// same as a sitemap -- there's nothing in a product feed that isn't already
// visible on the storefront itself. Mirrors BOSBA Premium Foods' feed.
const googleShoppingFeedMiddleware = createMiddleware().server(async ({ next }) => {
  const request = getRequest();
  if (new URL(request.url).pathname !== "/feed/google-shopping.xml") return next();

  const xml = await buildGoogleShoppingFeedXml();
  return new Response(xml, {
    headers: {
      "content-type": "application/xml; charset=utf-8",
      "cache-control": "public, max-age=600",
    },
  });
});

// Dynamic sitemap built from published products + categories so search engines
// always see current URLs. Cached for an hour at the edge.
const sitemapMiddleware = createMiddleware().server(async ({ next }) => {
  const request = getRequest();
  if (new URL(request.url).pathname !== "/sitemap.xml") return next();

  const db = getDb();
  const [prods, cats] = await Promise.all([
    db
      .select({ id: products.id, title: products.title, updated_at: products.updated_at })
      .from(products)
      .where(eq(products.status, "published")),
    db.select({ slug: categories.slug }).from(categories),
  ]);

  const staticUrls = [
    { loc: `${SITE}/`, priority: "1.0" },
    { loc: `${SITE}/shop`, priority: "0.9" },
  ];
  const catUrls = cats.map((c) => ({
    loc: `${SITE}/shop?category=${encodeURIComponent(c.slug)}`,
    priority: "0.7",
  }));
  const prodUrls = prods.map((p) => ({
    loc: `${SITE}/product/${slugify(p.title) || p.id}`,
    lastmod: p.updated_at ? new Date(p.updated_at).toISOString().slice(0, 10) : undefined,
    priority: "0.8",
  }));

  const body = [...staticUrls, ...catUrls, ...prodUrls]
    .map(
      (u) =>
        `  <url><loc>${u.loc}</loc>${
          "lastmod" in u && u.lastmod ? `<lastmod>${u.lastmod}</lastmod>` : ""
        }<priority>${u.priority}</priority></url>`,
    )
    .join("\n");

  const xml = `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${body}\n</urlset>`;
  return new Response(xml, {
    headers: {
      "content-type": "application/xml; charset=utf-8",
      "cache-control": "public, max-age=3600",
    },
  });
});

// Server functions are same-origin RPC endpoints; reject cross-site requests.
const csrfMiddleware = createCsrfMiddleware({
  filter: (ctx) => ctx.handlerType === "serverFn",
});

export const startInstance = createStart(() => ({
  requestMiddleware: [
    securityHeadersMiddleware,
    errorMiddleware,
    csrfMiddleware,
    authMiddleware,
    mediaMiddleware,
    tiktokImageMiddleware,
    assetlinksMiddleware,
    sitemapMiddleware,
    productFeedMiddleware,
    googleShoppingFeedMiddleware,
  ],
}));
