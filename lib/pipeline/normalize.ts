import { createHash } from "node:crypto";

/**
 * Canonical form used for dedup (D2). Two submissions are "the same lead" if
 * they differ only in case, whitespace, invisible characters, Unicode form or
 * leading forward/reply prefixes. Source and channel are deliberately NOT part
 * of the key: the same text via UI, CSV and webhook is one lead.
 */
export function normalizeForHash(raw: string): string {
  return raw
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[​-‍⁠﻿]/g, "") // zero-width chars, BOM
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^((fwd?|re)\s*:\s*)+/, "");
}

export function contentHash(raw: string): string {
  return createHash("sha256").update(normalizeForHash(raw)).digest("hex");
}
