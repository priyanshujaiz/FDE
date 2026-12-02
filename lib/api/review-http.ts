import { ReviewError } from "../leads/errors";

export type IdContext = { params: Promise<{ id: string }> };

/** Maps domain errors to HTTP; never leaks internals. */
export async function reviewResponse(fn: () => Promise<unknown>, okStatus = 200): Promise<Response> {
  try {
    return Response.json(await fn(), { status: okStatus });
  } catch (err) {
    if (err instanceof ReviewError) {
      return Response.json({ error: err.message, code: err.code, ...err.extra }, { status: err.status });
    }
    console.error("[review] unexpected error", err);
    return Response.json({ error: "Internal error", code: "internal_error" }, { status: 500 });
  }
}

/**
 * Optional JSON body (approve/reject note). Emptiness is judged by the bytes,
 * not the headers: curl -X POST sends no Content-Type, and fetch(url, {body: ""})
 * sends text/plain. Empty -> "no note"; a non-empty body must be JSON (<= 4 KB).
 */
export async function readOptionalJson(req: Request): Promise<{ ok: true; value: unknown } | { ok: false; res: Response }> {
  const fail = (status: number, code: string, error: string) => ({ ok: false as const, res: Response.json({ error, code }, { status }) });
  if (!req.body) return { ok: true, value: null };
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > 4 * 1024) {
      await reader.cancel().catch(() => {});
      return fail(413, "payload_too_large", "Request body must be at most 4096 bytes");
    }
    chunks.push(value);
  }
  const text = new TextDecoder().decode(Buffer.concat(chunks));
  if (!text.trim()) return { ok: true, value: null };
  if (!/^application\/json\s*(;|$)/i.test((req.headers.get("content-type") ?? "").trim())) {
    return fail(415, "unsupported_media_type", "Content-Type must be application/json");
  }
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch {
    return fail(400, "invalid_json", "Request body is not valid JSON");
  }
}
