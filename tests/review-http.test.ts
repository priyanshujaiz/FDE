import { describe, expect, it } from "vitest";
import { readOptionalJson } from "../lib/api/review-http";

const post = (body?: string, headers: Record<string, string> = {}) =>
  new Request("http://x/api/leads/1/approve", { method: "POST", body, headers });

describe("readOptionalJson (approve/reject note body)", () => {
  it("treats a missing or empty body as no note, even without headers", async () => {
    expect(await readOptionalJson(post())).toEqual({ ok: true, value: null });
    expect(await readOptionalJson(post(""))).toEqual({ ok: true, value: null });
  });
  it("parses a JSON note", async () => {
    expect(await readOptionalJson(post('{"note":"x"}', { "content-type": "application/json" }))).toEqual({ ok: true, value: { note: "x" } });
  });
  it("415 for a non-empty non-JSON body; 400 for malformed JSON", async () => {
    const a = await readOptionalJson(post("note=x"));
    expect(a.ok ? 0 : a.res.status).toBe(415);
    const b = await readOptionalJson(post("{bad", { "content-type": "application/json" }));
    expect(b.ok ? 0 : b.res.status).toBe(400);
  });
});
