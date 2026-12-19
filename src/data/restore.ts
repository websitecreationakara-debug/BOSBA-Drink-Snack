import { createServerFn } from "@tanstack/react-start";
import { getRequest } from "@tanstack/react-start/server";
import { env } from "cloudflare:workers";
import { requireAdmin } from "./_auth";
import { getAuth } from "@/lib/auth";
import { logAdminAction } from "@/lib/audit";

// Cloudflare account/database identifiers — stable, matches wrangler.jsonc.
const ACCOUNT_ID = "a83815bcb10b7056fc34d19071b3b3eb";
// FIXED: this was carrying Bosba Premium Foods' database id (fork-copy bug,
// never updated) — a restore here would have silently overwritten the
// SIBLING site's production database instead of this one's. Now matches
// this project's own wrangler.jsonc d1_databases[0].database_id.
const DATABASE_ID = "8c9071e1-c1ce-4649-8b53-a05a8a0c50d5";

type D1ApiResponse = {
  success: boolean;
  errors?: unknown;
  result?: { success: boolean }[];
};

// getAuth() is typed via `betterAuth<BetterAuthOptions>(...)`, which erases
// the plugin-specific endpoint types — `verifyTOTP` exists at runtime (the
// twoFactor plugin's totp sub-plugin is enabled by default) but isn't on the
// inferred type. Narrow just the bit we need instead of reaching for `any`.
type VerifyTotpApi = {
  verifyTOTP: (args: { body: { code: string }; headers: Headers }) => Promise<unknown>;
};

// Applies an uploaded SQL dump (as produced by `npm run backup`) to the LIVE
// production database via Cloudflare's D1 HTTP API — the same mechanism
// `wrangler d1 execute --remote` uses. Goes through the API rather than this
// Worker's own D1 binding because a multi-MB, multi-thousand-statement dump
// needs to be sent as one request; the binding's query() is for app queries,
// not bulk restores. Requires the admin to type "RESTORE" exactly, checked
// here (not just client-side) since this is irreversible.
export const restoreDatabase = createServerFn({ method: "POST" })
  .inputValidator((d: FormData) => {
    if (!(d instanceof FormData)) throw new Error("Expected multipart form data");
    return d;
  })
  .handler(async ({ data }) => {
    const user = await requireAdmin();

    const confirm = data.get("confirm");
    if (confirm !== "RESTORE") {
      throw new Error('Confirmation text did not match. Type "RESTORE" exactly.');
    }

    // Step-up re-auth: a valid session cookie alone (e.g. stolen via XSS or
    // left signed in on a shared machine) must not be enough to wipe the
    // production database — the admin has to prove they hold the TOTP device
    // right now, separately from however the session was established.
    const totpCode = data.get("totpCode");
    if (typeof totpCode !== "string" || !totpCode.trim()) {
      throw new Error("Enter your current authenticator code to restore the database.");
    }
    try {
      await (getAuth().api as unknown as VerifyTotpApi).verifyTOTP({
        body: { code: totpCode.trim() },
        headers: getRequest().headers,
      });
    } catch {
      throw new Error("Invalid authenticator code. Restore cancelled.");
    }

    const file = data.get("file");
    if (!(file instanceof File)) throw new Error("No backup file provided");
    if (!file.name.endsWith(".sql")) throw new Error("Expected a .sql backup file");

    // Log before running the restore itself, so an attempted-but-failed
    // restore is still recorded — this is the single most destructive action
    // in the app and previously had zero audit trail.
    await logAdminAction(user, "db_restore", { fileName: file.name, fileSizeBytes: file.size });

    const sql = await file.text();
    if (!sql.trim()) throw new Error("Uploaded file is empty");

    const token = env.CLOUDFLARE_D1_RESTORE_TOKEN;
    if (!token) throw new Error("Restore is not configured on this server (missing token)");

    const res = await fetch(
      `https://api.cloudflare.com/client/v4/accounts/${ACCOUNT_ID}/d1/database/${DATABASE_ID}/query`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ sql }),
      },
    );

    const json = (await res.json()) as D1ApiResponse;
    if (!res.ok || !json.success) {
      throw new Error(`Restore failed: ${JSON.stringify(json.errors ?? json)}`);
    }

    const statementResults = json.result ?? [];
    const failed = statementResults.filter((r) => !r.success).length;

    return {
      ok: true,
      statementsRun: statementResults.length,
      failed,
      fileName: file.name,
      fileSizeBytes: file.size,
    };
  });
