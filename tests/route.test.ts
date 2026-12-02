import { describe, expect, it } from "vitest";
import type { Enrichment, EnrichmentDetail } from "../lib/enrich";
import { route, type RouteInput } from "../lib/pipeline/route";
import type { ExtractedLead } from "../lib/pipeline/schema";

const extracted = (o: Partial<ExtractedLead> = {}): ExtractedLead => ({
  contact_name: "Aarav",
  email: "aarav@northstar.ai",
  company_name: "Northstar",
  company_domain: "northstar.ai",
  intent: "SALES",
  urgency: "MEDIUM",
  budget: "$12k",
  summary: "x",
  confidence_score: 0.9,
  missing_fields: [],
  ...o,
});
const enrichment = (o: Partial<Enrichment> = {}): Enrichment => ({
  domain_valid: true,
  is_free_email: false,
  website_live: true,
  website_status_code: 200,
  website_title: "Northstar",
  enrichment_errors: [],
  ...o,
});
const detail = (o: Partial<EnrichmentDetail> = {}): EnrichmentDetail => ({
  email_domain: "northstar.ai",
  email_dns: "VALID",
  dns_result: "ok",
  website_domain: "northstar.ai",
  website_outcome: "ok",
  website_final_url: "https://www.northstar.ai/",
  ...o,
});
const input = (o: {
  x?: Partial<ExtractedLead>;
  en?: Partial<Enrichment>;
  d?: Partial<EnrichmentDetail>;
  raw?: string;
  ok?: boolean;
}): RouteInput => ({
  rawText: o.raw ?? "some lead text",
  extractionOk: o.ok ?? true,
  extracted: extracted(o.x),
  enrichment: enrichment(o.en),
  detail: detail(o.d),
});

describe("route: PS routing table", () => {
  it("AUTO_QUALIFIED via verified business email (MX VALID)", () => {
    const r = route(input({}));
    expect(r.status).toBe("AUTO_QUALIFIED");
    expect(r.checks.identity_path).toBe("email_mx");
    expect(r.reasons.join()).toMatch(/Verified business email \(MX on northstar\.ai\)/);
  });

  it("PARTNERSHIP qualifies too; MX alone is enough even if the website is down", () => {
    const r = route(input({ x: { intent: "PARTNERSHIP" }, en: { website_live: false }, d: { website_outcome: "timeout" } }));
    expect(r.status).toBe("AUTO_QUALIFIED");
  });

  it("REJECTED: confident spam", () => {
    const r = route(input({ x: { intent: "SPAM", confidence_score: 0.96 } }));
    expect(r).toMatchObject({ status: "REJECTED", rule: "spam" });
  });

  it("REJECTED: UNKNOWN intent with no email -> No actionable request", () => {
    const r = route(input({ x: { intent: "UNKNOWN", email: null, confidence_score: 0.5 } }));
    expect(r).toMatchObject({ status: "REJECTED", reasons: ["No actionable request"] });
  });

  it("REJECTED: no alphabetic characters", () => {
    const r = route(input({ raw: "!!!! 1234 ????" }));
    expect(r).toMatchObject({ status: "REJECTED", rule: "no_letters" });
  });

  it("non-Latin scripts are letters (not rejected)", () => {
    expect(route(input({ raw: "मुझे कोटेशन चाहिए" })).checks.has_letters).toBe(true);
    expect(route(input({ raw: "見積もりをお願いします" })).checks.has_letters).toBe(true);
  });

  it("NEEDS_REVIEW: SUPPORT request", () => {
    const r = route(input({ x: { intent: "SUPPORT" } }));
    expect(r.status).toBe("NEEDS_REVIEW");
    expect(r.reasons).toContain("SUPPORT request");
  });

  it("NEEDS_REVIEW: low confidence", () => {
    const r = route(input({ x: { confidence_score: 0.62 } }));
    expect(r.reasons).toEqual(["Confidence 0.62 is below the required 0.75"]);
  });

  it("NEEDS_REVIEW: LLM unavailable (extraction failed) without any other checks", () => {
    const r = route({ ...input({ ok: false }), extractionFailure: "gemini server_error (503)", enrichment: null, detail: null });
    expect(r).toMatchObject({ status: "NEEDS_REVIEW", rule: "extraction_failed", reasons: ["LLM unavailable (gemini server_error (503))"] });
  });
});

describe("route: R1 free email / domain consistency", () => {
  it("free email always goes to review, even with a live website and MX", () => {
    const r = route(input({
      x: { email: "aarav@gmail.com" },
      en: { is_free_email: true },
      d: { email_domain: "gmail.com" },
    }));
    expect(r.status).toBe("NEEDS_REVIEW");
    expect(r.reasons).toContain("Free email domain (gmail.com)");
    expect(r.checks.website_matches_email_domain).toBe(false);
  });

  it("website fallback qualifies only when DNS is UNKNOWN and the website is on the email domain", () => {
    const r = route(input({ en: { domain_valid: false }, d: { email_dns: "UNKNOWN", dns_result: "timeout" } }));
    expect(r.status).toBe("AUTO_QUALIFIED");
    expect(r.checks.identity_path).toBe("website_fallback");
  });

  it("www twin counts as the same domain for the fallback", () => {
    const r = route(input({ en: { domain_valid: false }, d: { email_dns: "UNKNOWN", dns_result: "timeout", website_domain: "www.northstar.ai" } }));
    expect(r.status).toBe("AUTO_QUALIFIED");
  });

  it("no fallback when the website is on a different domain than the email", () => {
    const r = route(input({ en: { domain_valid: false }, d: { email_dns: "UNKNOWN", dns_result: "timeout", website_domain: "stripe.com" } }));
    expect(r.status).toBe("NEEDS_REVIEW");
    expect(r.reasons).toContain("Company website (stripe.com) does not match email domain (northstar.ai)");
  });

  it.each(["nxdomain", "no_mx", "null_mx"] as const)(
    "no fallback when DNS is definitively INVALID (%s), even with a live matching website",
    (result) => {
      const r = route(input({ en: { domain_valid: false }, d: { email_dns: "INVALID", dns_result: result } }));
      expect(r.status).toBe("NEEDS_REVIEW");
      expect(r.checks.identity_ok).toBe(false);
    },
  );
});

describe("route: suspicious infrastructure", () => {
  it("a company domain resolving to a private address is never auto-qualified, even with valid MX", () => {
    const r = route(input({ en: { website_live: false, website_status_code: null }, d: { website_outcome: "blocked" } }));
    expect(r.status).toBe("NEEDS_REVIEW");
    expect(r.checks.website_blocked).toBe(true);
    expect(r.reasons).toEqual(["Company domain resolves to a private or reserved address"]);
  });
});

describe("route: R3 conservative rejection", () => {
  it("low-confidence spam goes to review, never rejected or qualified", () => {
    const r = route(input({ x: { intent: "SPAM", confidence_score: 0.3 } }));
    expect(r.status).toBe("NEEDS_REVIEW");
    expect(r.reasons[0]).toMatch(/Possible spam \(confidence 0\.30/);
  });

  it("spam exactly at the threshold is rejected", () => {
    expect(route(input({ x: { intent: "SPAM", confidence_score: 0.6 } })).status).toBe("REJECTED");
  });

  it("UNKNOWN with an email goes to review (someone left a way to reach them)", () => {
    const r = route(input({ x: { intent: "UNKNOWN", confidence_score: 0.95 } }));
    expect(r.status).toBe("NEEDS_REVIEW");
    expect(r.reasons).toContain("Intent unclear");
  });

  it("a confident SPAM with perfect business evidence is still REJECTED, not qualified", () => {
    expect(route(input({ x: { intent: "SPAM", confidence_score: 0.99 } })).status).toBe("REJECTED");
  });
});

describe("route: R4 reasons", () => {
  it("lists EVERY failed check (FreightPulse: no MX + off-domain redirect)", () => {
    const r = route(input({
      x: { email: "neha@freightpulse.com", company_domain: "freightpulse.com", confidence_score: 0.95 },
      en: { domain_valid: false, website_live: false, website_status_code: 403 },
      d: {
        email_domain: "freightpulse.com",
        email_dns: "INVALID",
        dns_result: "no_mx",
        website_domain: "freightpulse.com",
        website_outcome: "redirected_off_domain",
      },
    }));
    expect(r.status).toBe("NEEDS_REVIEW");
    expect(r.reasons).toEqual([
      "Email domain has no MX records (freightpulse.com)",
      "Website not verified: redirected off-domain",
    ]);
  });

  it("combines intent, confidence and contact reasons", () => {
    const r = route(input({ x: { intent: "SUPPORT", confidence_score: 0.4, email: null }, d: { email_domain: null, email_dns: "NOT_CHECKED" } }));
    expect(r.reasons).toEqual([
      "SUPPORT request",
      "Confidence 0.40 is below the required 0.75",
      "No email address",
    ]);
  });

  it("is deterministic", () => {
    const i = input({ x: { confidence_score: 0.5 } });
    expect(route(i)).toEqual(route(structuredClone(i)));
  });
});
