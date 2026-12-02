import { ReviewError } from "../leads/review";
import { readJsonBody } from "./validate";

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

/** Optional JSON body (approve/reject note): empty body -> null. */
export async function readOptionalJson(req: Request): Promise<{ ok: true; value: unknown } | { ok: false; res: Response }> {
  const len = req.headers.get("content-length");
  if (!req.body || len === "0") return { ok: true, value: null };
  const r = await readJsonBody(req, 4 * 1024);
  return r.ok ? r : { ok: false, res: Response.json(r.error.body, { status: r.error.status }) };
}
