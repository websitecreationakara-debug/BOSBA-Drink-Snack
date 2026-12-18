import { eq } from "drizzle-orm";
import { getDb } from "@/db";
import { app_rate_limit } from "@/db/schema";

export class RateLimitError extends Error {
  constructor(message = "Too many requests. Please wait a moment and try again.") {
    super(message);
    this.name = "RateLimitError";
  }
}

// Simple D1-backed fixed-window limiter for public server functions outside
// better-auth's own limiter (see auth.ts) — e.g. checkout and promo-code
// lookups, which are unauthenticated and otherwise unthrottled. Fails open on
// DB errors (logs and allows the request) so a limiter hiccup can't take down
// checkout; this mirrors the best-effort pattern used for audit logging.
export async function enforceRateLimit(
  key: string,
  limit: number,
  windowMs: number,
): Promise<void> {
  const db = getDb();
  const now = Date.now();
  try {
    const [row] = await db.select().from(app_rate_limit).where(eq(app_rate_limit.key, key));
    if (!row || now - row.window_start >= windowMs) {
      await db
        .insert(app_rate_limit)
        .values({ key, count: 1, window_start: now })
        .onConflictDoUpdate({ target: app_rate_limit.key, set: { count: 1, window_start: now } });
      return;
    }
    if (row.count >= limit) {
      throw new RateLimitError();
    }
    await db
      .update(app_rate_limit)
      .set({ count: row.count + 1 })
      .where(eq(app_rate_limit.key, key));
  } catch (e) {
    if (e instanceof RateLimitError) throw e;
    console.error("[rate-limit] check failed, allowing request", e);
  }
}

// Cloudflare puts the real client IP in cf-connecting-ip; x-forwarded-for can
// be a spoofed proxy chain. Matches the key source used in auth.ts/audit.ts.
export function clientIp(request: Request): string {
  return request.headers.get("cf-connecting-ip") ?? "unknown";
}
