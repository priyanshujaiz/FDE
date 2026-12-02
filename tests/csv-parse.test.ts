import { describe, expect, it } from "vitest";
import { parseCsv } from "../lib/batches/parse";

const ok = (csv: string) => {
  const r = parseCsv(csv);
  if (!r.ok) throw new Error(`expected ok, got ${r.code}: ${r.error}`);
  return r.rows;
};
const fail = (csv: string) => {
  const r = parseCsv(csv);
  if (r.ok) throw new Error("expected failure");
  return r;
};

describe("parseCsv: file-level rules", () => {
  it("rejects empty files, header-only files and missing required headers", () => {
    expect(fail("").code).toBe("empty_file");
    expect(fail("﻿  \n \n").code).toBe("empty_file");
    expect(fail("source,raw_text\n").code).toBe("no_rows");
    const m = fail("source,text\nemail,hi");
    expect(m.code).toBe("missing_headers");
    expect(m.error).toMatch(/raw_text/);
    expect(fail("Source,raw_text,source\nemail,hi,x").code).toBe("duplicate_header");
  });

  it("rejects more than 100 data rows", () => {
    const csv = "source,raw_text\n" + Array.from({ length: 101 }, (_, i) => `email,lead ${i}`).join("\n");
    expect(fail(csv).code).toBe("too_many_rows");
  });

  it("normalizes headers: BOM, case, whitespace; ignores unknown columns", () => {
    const rows = ok("﻿ Source , RAW_TEXT ,External_ID,notes\r\nemail,Need a quote from acme.io,crm-1,ignored\r\n");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ state: "pending", source: "email", externalId: "crm-1", rawText: "Need a quote from acme.io" });
  });
});

describe("parseCsv: messy rows (torture file)", () => {
  const csv = [
    "source,raw_text,external_id",
    `email,"Hi, I'm Aarav from Northstar (northstar.ai), budget $12k",r1`, // quoted comma
    `form,"Line one\nline two, with ""quotes""",r2`, // embedded newline + escaped quotes
    ``, // empty line: skipped
    `dm,,r3`, // empty raw_text
    `,Some text with no source,r4`, // missing source
    `sms,hello,r5`, // unknown source
    `email,${"x".repeat(5001)},r6`, // too long
    `email,Need a quote, budget 5k,r7`, // unquoted comma -> extra field
    `email,"hi, i'm Aarav from Northstar (northstar.ai), budget $12k",r8`, // in-file duplicate of row 1 (case)
    `transcript,短い日本語のメッセージ,r9`, // non-Latin OK
    `email,!!!! 1234,r10`, // valid row: rejection is the router's job
  ].join("\n");
  const rows = ok(csv);
  const byExt = Object.fromEntries(rows.map((r) => [r.externalId, r]));

  it("keeps quoted commas, newlines and escaped quotes intact", () => {
    expect(byExt.r1).toMatchObject({ state: "pending", rawText: "Hi, I'm Aarav from Northstar (northstar.ai), budget $12k" });
    expect(byExt.r2).toMatchObject({ state: "pending", rawText: 'Line one\nline two, with "quotes"' });
  });

  it("skips empty lines without counting them", () => {
    expect(rows.map((r) => r.rowNumber)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  });

  it("marks bad rows invalid with the API's reasons, without stopping the file", () => {
    expect(byExt.r3).toMatchObject({ state: "invalid", error: "raw_text must not be empty" });
    expect(byExt.r4).toMatchObject({ state: "invalid", error: expect.stringMatching(/source is required/) });
    expect(byExt.r5).toMatchObject({ state: "invalid", error: expect.stringMatching(/source must be one of/) });
    expect(byExt.r6).toMatchObject({ state: "invalid", error: expect.stringMatching(/at most 5000/) });
    // Misaligned row: its external_id cell is garbage, so it is dropped; find it by row number.
    expect(rows.find((r) => r.rowNumber === 7)).toMatchObject({ state: "invalid", externalId: null, error: expect.stringMatching(/unquoted comma/) });
  });

  it("links in-file duplicates to the first occurrence (normalized hash)", () => {
    expect(byExt.r8).toMatchObject({ state: "duplicate_in_file", duplicateOfRow: 1 });
  });

  it("accepts non-Latin text and leaves content judgement to the pipeline", () => {
    expect(byExt.r9.state).toBe("pending");
    expect(byExt.r10.state).toBe("pending");
  });

  it("reports an unclosed quote as a malformed row", () => {
    const r = ok('source,raw_text\nemail,fine\nemail,"never closed');
    expect(r[0].state).toBe("pending");
    expect(r[1]).toMatchObject({ state: "invalid", error: expect.stringMatching(/Malformed CSV row/) });
  });

  it("tolerates trailing empty cells (Excel exports)", () => {
    expect(ok("source,raw_text\nemail,hello there,,,")[0].state).toBe("pending");
  });
});
