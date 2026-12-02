/**
 * Safe CSV writer (X2), shared by every export.
 *  - RFC 4180 quoting for commas, quotes, CR/LF.
 *  - Spreadsheet formula injection: a STRING cell starting with = + - @ TAB or
 *    CR is prefixed with ' so Excel/Sheets show it as text instead of running
 *    it (e.g. a lead whose message is "=HYPERLINK(...)"). Numbers and booleans
 *    are written as-is.
 *  - UTF-8 BOM so Excel detects the encoding (non-Latin text stays readable).
 */
const FORMULA_START = /^[=+\-@\t\r]/;

export function csvCell(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  let s = value instanceof Date ? value.toISOString() : typeof value === "object" ? JSON.stringify(value) : String(value);
  if (FORMULA_START.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function toCsv(headers: readonly string[], rows: readonly (readonly unknown[])[]): string {
  const lines = [headers.map(csvCell).join(","), ...rows.map((r) => r.map(csvCell).join(","))];
  return `﻿${lines.join("\r\n")}\r\n`;
}

export function csvResponse(csv: string, filename: string): Response {
  return new Response(csv, {
    headers: {
      "content-type": "text/csv; charset=utf-8",
      "content-disposition": `attachment; filename="${filename.replace(/[^\w.-]/g, "_")}"`,
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    },
  });
}
