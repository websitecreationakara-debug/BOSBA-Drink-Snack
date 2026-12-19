import { eq, sql } from "drizzle-orm";
import { getDb } from "@/db";
import { rateLimit } from "@/db/schema";

// Reuses better-auth's own `rate_limit` table (a fixed-window counter keyed
// by `key`, storage: "database" in src/lib/auth.ts) for app-level endpoints
// that aren't behind better-auth's own routing — checkout, promo codes,
// payment polling. A plain in-memory counter would reset every time
// Cloudflare recycles the Worker isolate, making it useless in production;
// this is why better-auth's own limiter is D1-backed instead. Keys are
// prefixed (e.g. "order:<ip>") so they can't collide with better-auth's own
// path-based keys.
export async function isRateLimited(
  key: string,
  { limit, windowSeconds }: { limit: number; windowSeconds: number },
): Promise<boolean> {
  const db = getDb();
  const now = Date.now();
  const windowMs = windowSeconds * 1000;
  const [row] = await db.select().from(rateLimit).where(eq(rateLimit.key, key));

  if (!row || row.lastRequest == null || now - row.lastRequest > windowMs) {
    await db
      .insert(rateLimit)
      .values({ id: crypto.randomUUID(), key, count: 1, lastRequest: now })
      .onConflictDoUpdate({ target: rateLimit.key, set: { count: 1, lastRequest: now } });
    return false;
  }

  if ((row.count ?? 0) >= limit) return true;

  await db
    .update(rateLimit)
    .set({ count: sql`${rateLimit.count} + 1` })
    .where(eq(rateLimit.key, key));
  return false;
}

// True client IP on Cloudflare — x-forwarded-for can be a spoofable proxy
// chain, cf-connecting-ip can't. Same header better-auth's own limiter keys on
// (src/lib/auth.ts advanced.ipAddress.ipAddressHeaders).
export function clientIp(request: Request): string {
  return request.headers.get("cf-connecting-ip") ?? "unknown";
}
