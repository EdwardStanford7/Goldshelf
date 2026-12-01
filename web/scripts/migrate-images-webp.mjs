#!/usr/bin/env node
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { convertibleImageType, imageMigrationStatements, imageOwners } from "./lib/webp-migration.mjs";

const args = process.argv.slice(2);
if (args.includes("--help") || (!args.includes("--local") && !args.includes("--remote"))) {
    console.log(`Usage: node scripts/migrate-images-webp.mjs --local|--remote [--apply] [--limit 100] [--after OBJECT_KEY] [--concurrency 4]
  Dry-run is the default: reads and converts images without changing D1 or R2.
  --apply writes verified replacements and atomically changes references; original objects remain.
  --persist-to PATH selects local Wrangler v3 persistence (default .wrangler/state/v3).
  --quality 0.86 controls WebP encoding; conversions must save at least 5%.
  --concurrency 4 pipelines image transfers; database reference commits stay serial.
  --report PATH optionally saves a JSON report (no image bytes or credentials).
  Rerunning resumes naturally: replaced objects are no longer selected.
  Active ranking/repair sessions are preserved. Concurrent edits are skipped; rerun to retry.`);
    process.exit(args.includes("--help") ? 0 : 1);
}
const option = (name, fallback) => {
    const i = args.indexOf(name);
    if (i < 0) return fallback;
    if (!args[i + 1] || args[i + 1].startsWith("--")) throw new Error(`Missing value for ${name}`);
    return args[i + 1];
};
const remote = args.includes("--remote");
if (remote && args.includes("--local")) throw new Error("Choose either --local or --remote");
const limit = Number(option("--limit", "100"));
const quality = Number(option("--quality", "0.86"));
const concurrency = Number(option("--concurrency", "4"));
if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 8) throw new Error("Concurrency must be 1–8");
if (!Number.isInteger(limit) || limit < 1 || limit > 10000) throw new Error("Limit must be 1–10000");
if (!(quality > 0 && quality <= 1)) throw new Error("Quality must be greater than 0 and at most 1");
const apply = args.includes("--apply");
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const config = JSON.parse(await readFile(join(root, "wrangler.jsonc"), "utf8"));
const folder = await mkdtemp(join(tmpdir(), "goldshelf-webp-"));
let proxy; let browser;
const report = { mode: apply ? "apply" : "dry-run", remote, converted: 0, savedBytes: 0, rows: [] };
try {
    const configPath = join(folder, "wrangler.json");
    await writeFile(configPath, JSON.stringify({ name: "goldshelf-image-migration", compatibility_date: config.compatibility_date,
        d1_databases: [{ ...config.d1_databases.find((binding) => binding.binding === "DB"), remote }],
        r2_buckets: [{ ...config.r2_buckets.find((binding) => binding.binding === "IMAGES"), remote }]
    }));
    const { getPlatformProxy } = await import("wrangler");
    proxy = await getPlatformProxy({ configPath, envFiles: [], remoteBindings: remote,
        persist: remote ? false : { path: resolve(root, option("--persist-to", ".wrangler/state/v3")) } });
    const { DB: db, IMAGES: bucket } = proxy.env;
    const candidates = await db.prepare(`SELECT refs.object_key FROM (
      SELECT image_key AS object_key FROM entries WHERE image_key IS NOT NULL
      UNION SELECT image_key AS object_key FROM entry_queue WHERE image_key IS NOT NULL
      UNION SELECT image AS object_key FROM "user" WHERE image IS NOT NULL
    ) refs LEFT JOIN image_assets assets ON assets.object_key = refs.object_key
    WHERE refs.object_key > ? AND refs.object_key != '__media_rating_no_image__'
      AND COALESCE(assets.content_type, '') != 'image/webp' AND COALESCE(assets.deleting, 0) = 0
    ORDER BY refs.object_key LIMIT ?`).bind(option("--after", ""), limit).all();
    const { chromium } = await import("@playwright/test");
    browser = await chromium.launch({ headless: true });
    const page = await browser.newPage();
    console.log(`${report.mode} on ${remote ? "REMOTE" : "local"}: ${candidates.results.length} candidates`);
    let commitTail = Promise.resolve();
    async function commit(work) {
        const result = commitTail.then(work);
        commitTail = result.catch(() => {});
        return result;
    }
    async function convert(key) {
        const row = { key, status: "skipped" }; report.rows.push(row);
        const object = await bucket.get(key);
        if (!object) { row.status = "missing"; return; }
        const input = Buffer.from(await object.arrayBuffer());
        if (!convertibleImageType(input)) { row.status = "already-efficient-or-animated"; return; }
        let encoded;
        try { encoded = await page.evaluate(async ({ base64, quality }) => {
            const bitmap = await createImageBitmap(new Blob([Uint8Array.from(atob(base64), (c) => c.charCodeAt(0))]));
            try {
                if (bitmap.width * bitmap.height > 40_000_000) throw new Error("Image exceeds 40 megapixels");
                const canvas = document.createElement("canvas"); canvas.width = bitmap.width; canvas.height = bitmap.height;
                const ctx = canvas.getContext("2d"); if (!ctx) throw new Error("Canvas unavailable");
                ctx.drawImage(bitmap, 0, 0);
                const blob = await new Promise((resolve, reject) => canvas.toBlob((value) => value ? resolve(value) : reject(new Error("WebP conversion failed")), "image/webp", quality));
                if (blob.type !== "image/webp") throw new Error("Browser does not support WebP encoding");
                const bytes = new Uint8Array(await blob.arrayBuffer());
                let binary = "";
                for (let offset = 0; offset < bytes.length; offset += 32768) binary += String.fromCharCode(...bytes.subarray(offset, offset + 32768));
                return btoa(binary);
            } finally { bitmap.close(); }
        }, { base64: input.toString("base64"), quality });
        } catch (error) { row.status = "invalid-image"; row.error = String(error); return; }
        const output = Buffer.from(encoded, "base64");
        row.before = input.length; row.after = output.length;
        if (output.length >= input.length * 0.95) { row.status = "no-useful-savings"; return; }
        const hash = createHash("sha256").update(output).digest("hex");
        const newKey = `entry-images/sha256/${hash}`; row.newKey = newKey;
        if (apply) {
            const timestamp = Date.now();
            const reserved = await db.prepare(`INSERT INTO image_assets(content_hash, object_key, content_type, byte_size, created_at, last_referenced_at, unreferenced_at)
              VALUES(?,?,'image/webp',?,?,?,?) ON CONFLICT(content_hash) DO UPDATE SET last_referenced_at=excluded.last_referenced_at
              WHERE image_assets.deleting=0 RETURNING object_key`)
                .bind(hash, newKey, output.length, timestamp, timestamp, timestamp).all();
            if (!reserved.results.length) throw new Error("Replacement is being cleaned up; retry later");
            if (!await bucket.head(newKey)) await bucket.put(newKey, output, { httpMetadata: { contentType: "image/webp" } });
            const stored = await bucket.head(newKey);
            if (!stored || stored.size !== output.length) throw new Error("Replacement verification failed");
            const committed = await commit(async () => {
                const owners = await imageOwners(db, key);
                if (owners.length) {
                    try { await db.batch(imageMigrationStatements(db, key, newKey, owners, Date.now())); }
                    catch (error) {
                        if (String(error).includes("stale_mutation")) { row.status = "busy-retry"; return false; }
                        throw error;
                    }
                }
                return true;
            });
            if (!committed) return;
        }
        row.status = apply ? "converted" : "would-convert";
        report.converted++; report.savedBytes += input.length - output.length;
        console.log(`${row.status}: ${key} (${input.length} → ${output.length} bytes)`);
    }
    let cursor = 0;
    const workers = await Promise.allSettled(Array.from({ length: Math.min(concurrency, candidates.results.length) }, async () => {
        while (cursor < candidates.results.length) {
            const { object_key: key } = candidates.results[cursor++];
            await convert(key);
        }
    }));
    const failed = workers.find((result) => result.status === "rejected");
    if (failed) throw failed.reason;
    console.log(JSON.stringify({ ...report, rows: undefined, lastKey: report.rows.at(-1)?.key }, null, 2));
} finally {
    try {
        const destination = option("--report", null);
        if (destination) await writeFile(destination, JSON.stringify(report, null, 2));
    } finally {
        await Promise.allSettled([browser?.close(), proxy?.dispose()]);
        await rm(folder, { recursive: true, force: true });
    }
}
