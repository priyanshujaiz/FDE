import Papa from "papaparse";
import { parseIngestBody } from "../api/validate";
import { config } from "../config";
import type { Lead } from "../db/schema";
import { contentHash } from "../pipeline/normalize";

export type ParsedRow = {
  rowNumber: number; // 1-based data row (header excluded)
  externalId: string | null;
  source: Lead["source"] | null;
  rawText: string | null;
  contentHash: string | null;
  state: "pending" | "invalid" | "duplicate_in_file";
  error: string | null;
  duplicateOfRow: number | null;
};

export type ParseResult =
  | { ok: true; headers: string[]; rows: ParsedRow[] }
  | { ok: false; code: string; error: string };

const REQUIRED = ["source", "raw_text"] as const;
const normalizeHeader = (h: string) => h.replace(/^﻿/, "").trim().toLowerCase();

/**
 * Untrusted CSV -> rows (P5). The whole file is rejected only for file-level
 * problems (empty, missing required headers, too many rows). Anything wrong
 * with a single row marks that row `invalid` with a reason and the rest go on.
 * Row validation reuses the exact /api/ingest rules, so a row is accepted iff
 * the same JSON would be accepted by the API.
 */
export function parseCsv(text: string): ParseResult {
  const body = text.replace(/^﻿/, "");
  if (!body.trim()) return { ok: false, code: "empty_file", error: "The CSV file is empty" };

  const parsed = Papa.parse<string[]>(body, { header: false, skipEmptyLines: "greedy" });
  const [headerRow, ...dataRows] = parsed.data;
  if (!headerRow) return { ok: false, code: "empty_file", error: "The CSV file is empty" };

  const headers = headerRow.map(normalizeHeader);
  const missing = REQUIRED.filter((h) => !headers.includes(h));
  if (missing.length) {
    return {
      ok: false,
      code: "missing_headers",
      error: `Missing required column${missing.length > 1 ? "s" : ""}: ${missing.join(", ")}. Found: ${headers.filter(Boolean).join(", ") || "(none)"}`,
    };
  }
  const dupHeader = headers.find((h, i) => h && headers.indexOf(h) !== i);
  if (dupHeader) return { ok: false, code: "duplicate_header", error: `Column "${dupHeader}" appears more than once` };

  if (dataRows.length === 0) return { ok: false, code: "no_rows", error: "The CSV has a header but no data rows" };
  if (dataRows.length > config.batch.maxRows) {
    return { ok: false, code: "too_many_rows", error: `The CSV has ${dataRows.length} rows; the maximum is ${config.batch.maxRows}` };
  }

  // Parser errors are reported per row (data index = Papa row - 1 for the header).
  const parserErrors = new Map<number, string>();
  for (const e of parsed.errors) {
    if (typeof e.row === "number" && e.row > 0) parserErrors.set(e.row - 1, `${e.code}: ${e.message}`);
  }

  const col = (name: string) => headers.indexOf(name);
  const iSource = col("source");
  const iText = col("raw_text");
  const iExt = col("external_id");
  const firstSeen = new Map<string, number>();

  const rows = dataRows.map((cells, idx): ParsedRow => {
    const rowNumber = idx + 1;
    const cell = (i: number) => (i >= 0 && i < cells.length ? cells[i] : undefined);
    const source = cell(iSource)?.trim() ?? "";
    const rawText = cell(iText) ?? "";
    const extRaw = cell(iExt)?.trim() ?? "";
    const base = {
      rowNumber,
      externalId: extRaw || null,
      source: null,
      rawText: rawText || null,
      contentHash: null,
      duplicateOfRow: null,
    };
    const invalid = (error: string): ParsedRow => ({ ...base, state: "invalid", error });

    const parseError = parserErrors.get(idx);
    if (parseError) return invalid(`Malformed CSV row (${parseError})`);
    // Extra non-empty cells usually mean an unquoted comma inside raw_text.
    if (cells.length > headers.length && cells.slice(headers.length).some((c) => c.trim() !== "")) {
      // Columns are misaligned, so no cell (not even external_id) can be trusted.
      return { ...invalid(`Row has ${cells.length} fields but the header has ${headers.length} (unquoted comma in raw_text?)`), externalId: null, rawText: cells.join(",") };
    }

    const v = parseIngestBody({ source: source || undefined, raw_text: rawText, external_id: extRaw || null });
    if (!v.ok) return invalid(v.error.body.error);

    const hash = contentHash(v.value.rawText);
    const first = firstSeen.get(hash);
    const valid = { ...base, source: v.value.source, rawText: v.value.rawText, contentHash: hash, error: null };
    if (first !== undefined) return { ...valid, state: "duplicate_in_file", duplicateOfRow: first };
    firstSeen.set(hash, rowNumber);
    return { ...valid, state: "pending" };
  });

  return { ok: true, headers, rows };
}

/** Accepted upload content types (P5). Browsers send Excel's type or nothing for .csv. */
export const CSV_TYPES = new Set(["text/csv", "application/vnd.ms-excel", "text/plain", "application/csv", ""]);
