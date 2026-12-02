import { config } from "../config";
import { LEAD_SOURCES, type Lead } from "../db/schema";

export type ApiError = {
  status: 400 | 413 | 415;
  body: { error: string; code: string; field?: string };
};
type Result<T> = { ok: true; value: T } | { ok: false; error: ApiError };

const fail = (status: ApiError["status"], code: string, error: string, field?: string): { ok: false; error: ApiError } => ({
  ok: false,
  error: { status, body: { error, code, ...(field ? { field } : {}) } },
});

/**
 * Reads an untrusted JSON body (D4): content-type must be JSON, size is
 * capped while streaming (Content-Length can be absent or lie), and parse
 * errors become 400s instead of exceptions.
 */
export async function readJsonBody(req: Request, maxBytes = config.api.maxBodyBytes): Promise<Result<unknown>> {
  const type = (req.headers.get("content-type") ?? "").trim();
  if (!/^application\/json\s*(;|$)/i.test(type)) {
    return fail(415, "unsupported_media_type", "Content-Type must be application/json");
  }
  const declared = Number(req.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) {
    return fail(413, "payload_too_large", `Request body must be at most ${maxBytes} bytes`);
  }
  if (!req.body) return fail(400, "invalid_json", "Request body is empty");

  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) {
      await reader.cancel().catch(() => {});
      return fail(413, "payload_too_large", `Request body must be at most ${maxBytes} bytes`);
    }
    chunks.push(value);
  }
  const text = new TextDecoder().decode(Buffer.concat(chunks));
  if (!text.trim()) return fail(400, "invalid_json", "Request body is empty");
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch {
    return fail(400, "invalid_json", "Request body is not valid JSON");
  }
}

export type IngestInput = { source: Lead["source"]; rawText: string; externalId: string | null };

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

/**
 * Make untrusted text storable. Postgres `text` cannot hold NUL (a raw \u0000
 * used to crash the insert with a 500), and unpaired UTF-16 surrogates are not
 * valid Unicode. Everything else (RTL marks, zero-width chars, emoji) is kept.
 */
export function sanitizeText(s: string): string {
  return s.replace(/\u0000/g, "").replace(LONE_SURROGATE, "\uFFFD");
}

/** Field validation for POST /api/ingest. raw_text is checked first (PS 2.1). */
export function parseIngestBody(body: unknown): Result<IngestInput> {
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    return fail(400, "invalid_body", "Request body must be a JSON object");
  }
  const b = body as Record<string, unknown>;

  if (b.raw_text === undefined || b.raw_text === null) {
    return fail(400, "missing_field", "raw_text is required", "raw_text");
  }
  if (typeof b.raw_text !== "string") {
    return fail(400, "invalid_type", "raw_text must be a string", "raw_text");
  }
  const rawText = sanitizeText(b.raw_text);
  if (rawText.trim() === "") {
    return fail(400, "empty_field", "raw_text must not be empty", "raw_text");
  }
  if (rawText.length > config.api.maxRawTextChars) {
    return fail(413, "raw_text_too_long", `raw_text must be at most ${config.api.maxRawTextChars} characters`, "raw_text");
  }

  // No silent default: a wrong source would corrupt attribution.
  const allowed = LEAD_SOURCES.join(", ");
  if (b.source === undefined || b.source === null) {
    return fail(400, "missing_field", `source is required (one of: ${allowed})`, "source");
  }
  if (typeof b.source !== "string" || !(LEAD_SOURCES as readonly string[]).includes(b.source)) {
    return fail(400, "invalid_value", `source must be one of: ${allowed}`, "source");
  }

  let externalId: string | null = null;
  if (b.external_id !== undefined && b.external_id !== null) {
    if (typeof b.external_id !== "string" || b.external_id.length > config.api.maxExternalIdChars) {
      return fail(400, "invalid_value", `external_id must be a string of at most ${config.api.maxExternalIdChars} characters`, "external_id");
    }
    externalId = sanitizeText(b.external_id);
  }

  return { ok: true, value: { source: b.source as Lead["source"], rawText, externalId } };
}
