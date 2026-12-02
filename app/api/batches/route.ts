import { after, connection } from "next/server";
import { clientIp, hitRateLimit } from "@/lib/api/rate-limit";
import { CSV_TYPES, parseCsv } from "@/lib/batches/parse";
import { BatchBusyError, createBatch, drainBatch, getBatch, listBatches } from "@/lib/batches/worker";
import { config } from "@/lib/config";

// after() keeps working for up to ~240s once the response is sent; stay under the 300s cap.
export const maxDuration = 300;

const err = (status: number, code: string, error: string, headers: Record<string, string> = {}) =>
  Response.json({ error, code }, { status, headers });

/** Recent batches (P8). Visible to everyone: there are no accounts. */
export async function GET() {
  await connection();
  return Response.json({ batches: await listBatches(10) });
}

/**
 * CSV upload (multipart/form-data, field "file"). Validation runs before the
 * rate limit and before anything is stored; the response returns as soon as
 * rows are queued, and processing continues in after() + browser ticks.
 */
export async function POST(req: Request) {
  const type = req.headers.get("content-type") ?? "";
  if (!type.toLowerCase().startsWith("multipart/form-data")) {
    return err(415, "unsupported_media_type", "Upload the CSV as multipart/form-data with a 'file' field");
  }
  const declared = Number(req.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > config.batch.maxFileBytes + 64 * 1024) {
    return err(413, "file_too_large", "The CSV must be at most 1 MB");
  }

  let file: File;
  try {
    const f = (await req.formData()).get("file");
    if (!(f instanceof File)) return err(400, "missing_file", "No file was uploaded (expected a 'file' field)");
    file = f;
  } catch {
    return err(400, "invalid_form", "Could not read the upload");
  }
  if (file.size > config.batch.maxFileBytes) return err(413, "file_too_large", "The CSV must be at most 1 MB");
  if (!/\.csv$/i.test(file.name) || !CSV_TYPES.has(file.type.split(";")[0].trim().toLowerCase())) {
    return err(415, "not_csv", "Only .csv files are accepted");
  }

  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(await file.arrayBuffer());
  } catch {
    return err(400, "not_utf8", "The file must be UTF-8 encoded (re-export it as 'CSV UTF-8')");
  }
  const parsed = parseCsv(text);
  if (!parsed.ok) return err(400, parsed.code, parsed.error);

  const rl = await hitRateLimit(clientIp(req.headers), "csv", config.batch.uploadsPerHour, 3600);
  if (!rl.allowed) {
    return err(429, "rate_limited", `Upload limit reached: ${config.batch.uploadsPerHour} CSV uploads per hour`, {
      "Retry-After": String(rl.retryAfter),
    });
  }

  try {
    const batch = await createBatch(file.name.slice(0, 200), parsed.rows);
    if (batch.status === "processing") after(() => drainBatch(batch.id, 240_000).catch((e) => console.error("[batch] drain failed", e)));
    return Response.json(await getBatch(batch.id), { status: 201 });
  } catch (e) {
    if (e instanceof BatchBusyError) return err(429, "batches_busy", e.message, { "Retry-After": "60" });
    console.error("[batch] create failed", e);
    return err(500, "internal_error", "Could not create the batch");
  }
}
