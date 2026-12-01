import { describe, expect, it } from "vitest";
import { contentHash, normalizeForHash } from "../lib/pipeline/normalize";

describe("dedup normalization", () => {
  it.each([
    ["Hello   World", "hello world"],
    ["  FWD: Re:  hello world\n", "hello world"],
    ["hello​world", "helloworld"],
    ["﻿hello", "hello"],
    ["ｈｅｌｌｏ", "hello"], // full-width -> NFKC
  ])("%j -> %j", (input, expected) => {
    expect(normalizeForHash(input)).toBe(expected);
  });

  it("same lead with formatting noise hashes the same", () => {
    expect(contentHash("Fwd: Need a quote,\n  priya@acme.io")).toBe(
      contentHash("need a quote, PRIYA@acme.io"),
    );
  });

  it("different content hashes differently", () => {
    expect(contentHash("budget $8k")).not.toBe(contentHash("budget $9k"));
  });

  it("only strips fwd/re as a prefix, not inside the text", () => {
    expect(normalizeForHash("please re: check")).toBe("please re: check");
  });
});
