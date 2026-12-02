import { describe, expect, it } from "vitest";
import { parseIngestBody, readJsonBody } from "../lib/api/validate";

const req = (body: BodyInit | null, type: string | null = "application/json", extra: Record<string, string> = {}) =>
  new Request("http://x/api/ingest", {
    method: "POST",
    body,
    headers: { ...(type ? { "content-type": type } : {}), ...extra },
  });

describe("readJsonBody", () => {
  it("415 for non-JSON content types", async () => {
    for (const t of ["text/plain", "application/x-www-form-urlencoded", null, "application/jsonx"]) {
      const r = await readJsonBody(req("{}", t));
      expect(r.ok ? 0 : r.error.status).toBe(415);
    }
  });

  it("accepts application/json with a charset", async () => {
    expect((await readJsonBody(req('{"a":1}', "application/json; charset=utf-8"))).ok).toBe(true);
  });

  it("400 for malformed or empty JSON", async () => {
    for (const b of ['{"raw_text": "x"', "", "   "]) {
      const r = await readJsonBody(req(b));
      expect(r.ok ? null : r.error.body.code).toBe("invalid_json");
    }
  });

  it("413 when the body exceeds the cap, even if Content-Length is missing or lies", async () => {
    const big = JSON.stringify({ raw_text: "a".repeat(30_000), source: "email" });
    const r1 = await readJsonBody(req(big));
    expect(r1.ok ? 0 : r1.error.status).toBe(413);

    // Streamed body with no Content-Length.
    const stream = new ReadableStream({
      start(c) {
        c.enqueue(new TextEncoder().encode(big));
        c.close();
      },
    });
    const r2 = await readJsonBody(new Request("http://x", { method: "POST", body: stream, headers: { "content-type": "application/json" }, duplex: "half" } as RequestInit));
    expect(r2.ok ? 0 : r2.error.status).toBe(413);
  });
});

describe("parseIngestBody", () => {
  const err = (b: unknown) => {
    const r = parseIngestBody(b);
    return r.ok ? null : { status: r.error.status, code: r.error.body.code, field: r.error.body.field };
  };

  it.each([
    [{ source: "email" }, 400, "missing_field"],
    [{ source: "email", raw_text: null }, 400, "missing_field"],
    [{ source: "email", raw_text: 123 }, 400, "invalid_type"],
    [{ source: "email", raw_text: ["hi"] }, 400, "invalid_type"],
    [{ source: "email", raw_text: "" }, 400, "empty_field"],
    [{ source: "email", raw_text: "   \n\t " }, 400, "empty_field"],
    [{ source: "email", raw_text: "a".repeat(5_001) }, 413, "raw_text_too_long"],
  ])("raw_text %#: %j -> %i %s", (body, status, code) => {
    expect(err(body)).toEqual({ status, code, field: "raw_text" });
  });

  it("raw_text is reported before source problems", () => {
    expect(err({})?.field).toBe("raw_text");
  });

  it.each([
    [{ raw_text: "hi" }, "missing_field"],
    [{ raw_text: "hi", source: "sms" }, "invalid_value"],
    [{ raw_text: "hi", source: "EMAIL" }, "invalid_value"],
    [{ raw_text: "hi", source: 1 }, "invalid_value"],
  ])("source %#: rejected, never defaulted", (body, code) => {
    expect(err(body)).toMatchObject({ status: 400, code, field: "source" });
  });

  it("rejects non-object bodies", () => {
    for (const b of [null, [], "text", 42]) expect(err(b)?.code).toBe("invalid_body");
  });

  it("validates external_id and ignores unknown fields", () => {
    expect(err({ raw_text: "hi", source: "dm", external_id: 5 })?.field).toBe("external_id");
    const ok = parseIngestBody({ raw_text: "hi", source: "dm", external_id: "row-7", is_admin: true });
    expect(ok).toEqual({ ok: true, value: { source: "dm", rawText: "hi", externalId: "row-7" } });
  });

  it("accepts exactly 5000 characters", () => {
    expect(parseIngestBody({ raw_text: "a".repeat(5_000), source: "form" }).ok).toBe(true);
  });

  it("strips NUL bytes and repairs lone surrogates (Postgres can't store NUL; found by the adversarial suite)", () => {
    const r = parseIngestBody({ source: "email", raw_text: "a\u0000b \ud800 c \u202Ed" });
    expect(r).toEqual({ ok: true, value: { source: "email", rawText: "ab \uFFFD c \u202Ed", externalId: null } });
    expect(parseIngestBody({ source: "email", raw_text: "\u0000\u0000 " })).toMatchObject({ ok: false });
  });
});
