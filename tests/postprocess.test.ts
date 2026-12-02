import { describe, expect, it } from "vitest";
import { deobfuscateEmails, normalizeDomain, postprocess, toAsciiDomain } from "../lib/pipeline/postprocess";
import { LlmOutputSchema, type LlmOutput } from "../lib/pipeline/schema";

const base: LlmOutput = {
  contact_name: null,
  email: null,
  company_name: null,
  company_domain: null,
  intent: "SALES",
  urgency: "MEDIUM",
  budget: null,
  summary: "x",
  confidence_score: 0.9,
};

describe("normalizeDomain", () => {
  it.each([
    ["https://www.Acme.io/about?x=1", "acme.io"],
    ["freightpulse.com", "freightpulse.com"],
    ["acme.io:8080", "acme.io"],
    ["sub.northstar.ai.", "sub.northstar.ai"],
    ["not a domain", null],
    ["localhost", null],
    ["192.168.0.1", null],
  ])("%s -> %s", (input, expected) => {
    expect(normalizeDomain(input)).toBe(expected);
  });
});

describe("G1 deobfuscateEmails / G2 international domains", () => {
  it.each([
    ["write to jane at shopify dot com", "write to jane@shopify.com"],
    ["omar [at] gitlab [dot] com", "omar@gitlab.com"],
    ["li (at) canva (dot) com today", "li@canva.com today"],
    ["mo {at} sub {dot} acme {dot} co {dot} uk", "mo@sub.acme.co.uk"],
    ["mixed: sam at acme.io", "mixed: sam@acme.io"],
  ])("%s", (input, out) => expect(deobfuscateEmails(input)).toBe(out));

  it("leaves ordinary prose alone", () => {
    expect(deobfuscateEmails("let's meet at noon at the office")).toBe("let's meet at noon at the office");
  });

  it("accepts an obfuscated email the model normalised, grounded via the de-obfuscated copy", () => {
    const { extracted } = postprocess({ ...base, email: "jane@shopify.com" }, "write to jane at shopify dot com");
    expect(extracted.email).toBe("jane@shopify.com");
    expect(extracted.company_domain).toBe("shopify.com");
  });

  it("international domains: Unicode kept for display, validated via punycode", () => {
    expect(normalizeDomain("https://www.München.de/")).toBe("münchen.de");
    expect(toAsciiDomain("münchen.de")).toBe("xn--mnchen-3ya.de");
    expect(toAsciiDomain("пример.рф")).toBe("xn--e1afmkfd.xn--p1ai");
    const { extracted } = postprocess({ ...base, email: "Info@Müller.de" }, "Kontakt: info@müller.de");
    expect(extracted.email).toBe("info@müller.de");
    expect(extracted.company_domain).toBe("müller.de");
  });
});

describe("postprocess", () => {
  it("keeps grounded values and computes missing_fields", () => {
    const text = "I'm Neha from FreightPulse (freightpulse.com), neha@freightpulse.com, budget $8k";
    const { extracted, corrections } = postprocess(
      {
        ...base,
        contact_name: "Neha",
        email: "Neha@FreightPulse.com",
        company_name: "FreightPulse",
        company_domain: "https://freightpulse.com",
        budget: "$8k",
      },
      text,
    );
    expect(extracted.email).toBe("neha@freightpulse.com");
    expect(extracted.company_domain).toBe("freightpulse.com");
    expect(extracted.missing_fields).toEqual([]);
    expect(extracted.confidence_score).toBe(0.9);
    expect(corrections).toEqual([]);
  });

  it("nulls a hallucinated email and caps confidence", () => {
    const { extracted, corrections } = postprocess(
      { ...base, email: "rahul@clinic.com" },
      "do u build ai agents? reach me at doc.rahul99@gmail.com",
    );
    expect(extracted.email).toBeNull();
    expect(extracted.missing_fields).toContain("email");
    expect(extracted.confidence_score).toBe(0.5);
    expect(corrections.join()).toMatch(/email: not found/);
  });

  it("does not accept a domain invented from the company name", () => {
    const { extracted } = postprocess(
      { ...base, company_name: "Acme Logistics", company_domain: "acmelogistics.com" },
      "Hi, this is Acme Logistics, we need help.",
    );
    expect(extracted.company_domain).toBeNull();
  });

  it("derives company_domain from a business email, never from a free one", () => {
    const biz = postprocess({ ...base, email: "aarav@northstar.ai" }, "mail aarav@northstar.ai");
    expect(biz.extracted.company_domain).toBe("northstar.ai");

    const free = postprocess({ ...base, email: "doc.rahul99@gmail.com" }, "doc.rahul99@gmail.com");
    expect(free.extracted.company_domain).toBeNull();
  });

  it("rejects a free provider returned as company_domain (seen live from Groq)", () => {
    const { extracted, corrections } = postprocess(
      { ...base, email: "doc.rahul99@gmail.com", company_domain: "gmail.com" },
      "reach me at doc.rahul99@gmail.com",
    );
    expect(extracted.company_domain).toBeNull();
    expect(extracted.missing_fields).toContain("company_domain");
    expect(corrections.join()).toMatch(/free email provider/);
  });

  it("nulls a budget whose amount is not in the text", () => {
    const { extracted } = postprocess({ ...base, budget: "$50,000" }, "we have about $12,000");
    expect(extracted.budget).toBeNull();
    const ok = postprocess({ ...base, budget: "$12,000" }, "we have about $12,000");
    expect(ok.extracted.budget).toBe("$12,000");
  });

  it("clamps confidence into [0,1]", () => {
    expect(postprocess({ ...base, confidence_score: 1.7 }, "").extracted.confidence_score).toBe(1);
    expect(postprocess({ ...base, confidence_score: -3 }, "").extracted.confidence_score).toBe(0);
  });
});

describe("LlmOutputSchema", () => {
  it("normalises enum case and placeholder nulls", () => {
    const r = LlmOutputSchema.parse({
      ...base,
      intent: " sales ",
      urgency: "low",
      email: "N/A",
      budget: "",
      confidence_score: "0.8",
    });
    expect(r.intent).toBe("SALES");
    expect(r.email).toBeNull();
    expect(r.budget).toBeNull();
    expect(r.confidence_score).toBe(0.8);
  });

  it("rejects missing keys and unknown enum values", () => {
    const missing: Partial<LlmOutput> = { ...base };
    delete missing.budget;
    expect(LlmOutputSchema.safeParse(missing).success).toBe(false);
    expect(LlmOutputSchema.safeParse({ ...base, intent: "HOT_LEAD" }).success).toBe(false);
    expect(LlmOutputSchema.safeParse({ ...base, confidence_score: "high" }).success).toBe(false);
  });
});
