import { createServerFn } from "@tanstack/react-start";
import { desc, eq } from "drizzle-orm";
import { getDb } from "@/db";
import { media } from "@/db/schema";
import { requireManager } from "./_auth";

// D1's hard limit is 2,000,000 bytes per row/BLOB; stay safely under it.
// Large originals are downscaled client-side (src/lib/image.ts) before hitting this.
const MAX_BYTES = 1_900_000;

// SVG has no fixed magic number (it's XML text), so a scripted SVG can't be
// caught by byte-signature sniffing alone — scan its markup for anything that
// could execute when the file is later opened directly (mediaMiddleware
// serves it back as image/svg+xml, which browsers render as a live document).
const SVG_DANGER_PATTERN =
  /<\s*script\b|on[a-z]+\s*=|javascript:|<\s*foreignobject\b|<\s*iframe\b|<\s*embed\b|<\s*object\b/i;

// Never trust the client-supplied `file.type` — it's just a string the
// uploader chose. Sniff real file content so a forged MIME type (e.g. an
// HTML/script payload labeled "image/svg+xml") can't get stored and later
// served back as a scriptable document under our own origin.
async function detectImageType(file: File): Promise<string | null> {
  const head = new Uint8Array(await file.slice(0, 16).arrayBuffer());
  const sig = (...bytes: number[]) => bytes.every((b, i) => head[i] === b);

  if (sig(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return "image/png";
  if (sig(0xff, 0xd8, 0xff)) return "image/jpeg";
  if (sig(0x47, 0x49, 0x46, 0x38)) return "image/gif";
  if (sig(0x52, 0x49, 0x46, 0x46) && head[8] === 0x57 && head[9] === 0x45 && head[10] === 0x42 && head[11] === 0x50)
    return "image/webp";

  // Not a recognized raster signature — check whether it's a (safe) SVG.
  const text = await file.text();
  if (!/^\s*(<\?xml[^>]*\?>\s*)?(<!--[\s\S]*?-->\s*)*<svg[\s>]/i.test(text)) return null;
  if (/<!doctype|<!entity/i.test(text)) return null; // XXE / entity-expansion risk
  if (SVG_DANGER_PATTERN.test(text)) return null; // scripted/active content
  return "image/svg+xml";
}

// Never select the `data` blob when listing — it would pull every image's bytes.
const metaColumns = {
  id: media.id,
  key: media.key,
  url: media.url,
  filename: media.filename,
  content_type: media.content_type,
  size: media.size,
  created_at: media.created_at,
};

export const listMedia = createServerFn({ method: "GET" }).handler(async () => {
  return getDb().select(metaColumns).from(media).orderBy(desc(media.created_at));
});

export const uploadMedia = createServerFn({ method: "POST" })
  .inputValidator((d: FormData) => {
    if (!(d instanceof FormData)) throw new Error("Expected multipart form data");
    return d;
  })
  .handler(async ({ data }) => {
    await requireManager();
    const file = data.get("file");
    if (!(file instanceof File)) throw new Error("No file provided");
    if (file.size > MAX_BYTES)
      throw new Error("Image is too large even after compression — try a smaller one");
    const detectedType = await detectImageType(file);
    if (!detectedType) throw new Error("Only image files are allowed");

    const dot = file.name.lastIndexOf(".");
    const ext = (dot > 0 ? file.name.slice(dot + 1) : "bin").toLowerCase();
    const slug =
      (dot > 0 ? file.name.slice(0, dot) : file.name)
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-+|-+$/g, "")
        .slice(0, 60) || "image";
    // Short random suffix keeps the URL readable while guaranteeing uniqueness.
    const key = `${slug}-${crypto.randomUUID().slice(0, 8)}.${ext}`;
    const url = `/media/${key}`;
    await getDb()
      .insert(media)
      .values({
        key,
        url,
        filename: file.name,
        content_type: detectedType,
        size: file.size,
        data: Buffer.from(await file.arrayBuffer()),
      });
    return { url, key };
  });

export const renameMedia = createServerFn({ method: "POST" })
  .inputValidator((d: { id: string; filename: string }) => d)
  .handler(async ({ data }) => {
    await requireManager();
    const filename = data.filename.trim();
    if (!filename) throw new Error("Name cannot be empty");
    await getDb().update(media).set({ filename }).where(eq(media.id, data.id));
    return { ok: true };
  });

export const deleteMedia = createServerFn({ method: "POST" })
  .inputValidator((d: { id: string }) => d)
  .handler(async ({ data }) => {
    await requireManager();
    await getDb().delete(media).where(eq(media.id, data.id));
    return { ok: true };
  });
