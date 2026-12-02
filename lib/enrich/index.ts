import { isFreeEmailDomain } from "../free-email-domains";
import { toAsciiDomain } from "../pipeline/postprocess";
import type { ExtractedLead } from "../pipeline/schema";
import { lookupMxCached, type MxOutcome, type MxResult } from "./dns";
import { checkWebsiteCached, type WebsiteOutcome, type WebsiteResult } from "./website";

/** Exactly the `enrichment` object from the PS response contract. */
export type Enrichment = {
  domain_valid: boolean;
  is_free_email: boolean;
  website_live: boolean;
  website_status_code: number | null;
  website_title: string | null;
  enrichment_errors: string[];
};

/**
 * DNS evidence in three states (R2). Only VALID proves the email domain;
 * only UNKNOWN (we couldn't tell) may fall back to the matching website.
 */
export type DnsStatus = "VALID" | "INVALID" | "UNKNOWN" | "NOT_CHECKED";

export function dnsStatus(outcome: MxOutcome | null | undefined): DnsStatus {
  if (!outcome) return "NOT_CHECKED";
  if (outcome === "ok") return "VALID";
  if (outcome === "nxdomain" || outcome === "no_mx" || outcome === "null_mx") return "INVALID";
  return "UNKNOWN"; // timeout / resolver error
}

/** Router inputs not in the PS shape; persisted on the lead. */
export type EnrichmentDetail = {
  email_domain: string | null;
  email_dns: DnsStatus;
  dns_result: MxOutcome | null;
  website_domain: string | null;
  website_outcome: WebsiteOutcome | null;
  website_final_url: string | null;
};

/** Enrichment plus the raw lookup details for the audit trace. */
export type EnrichmentResult = {
  enrichment: Enrichment;
  detail: EnrichmentDetail;
  dns: MxResult | null;
  website: WebsiteResult | null;
  duration_ms: number;
};

/**
 * Live enrichment (E3): MX + free-email use the email's domain, the website
 * check uses company_domain. Both run in parallel. Never throws: every
 * failure, timeout, block or skip ends up in enrichment_errors.
 */
export async function enrich(
  extracted: Pick<ExtractedLead, "email" | "company_domain">,
): Promise<EnrichmentResult> {
  const t0 = Date.now();
  const errors: string[] = [];
  // DNS and HTTP need ASCII hostnames: international domains go out as punycode (G2).
  const ascii = (d: string | null | undefined) => (d ? (toAsciiDomain(d) ?? d.toLowerCase()) : null);
  const emailDomain = ascii(extracted.email?.split("@").pop());
  const site = ascii(extracted.company_domain);

  const [dnsSettled, webSettled] = await Promise.allSettled([
    emailDomain ? lookupMxCached(emailDomain) : Promise.resolve(null),
    site ? checkWebsiteCached(site) : Promise.resolve(null),
  ]);

  let dns: MxResult | null = null;
  if (!emailDomain) errors.push("dns: no email to verify");
  else if (dnsSettled.status === "rejected") errors.push(`dns: unexpected error: ${String(dnsSettled.reason)}`);
  else {
    dns = dnsSettled.value;
    if (dns && !dns.valid && dns.error) errors.push(`dns: ${emailDomain}: ${dns.error}`);
  }

  let website: WebsiteResult | null = null;
  if (!site) errors.push("website: no company domain to check");
  else if (webSettled.status === "rejected") errors.push(`website: unexpected error: ${String(webSettled.reason)}`);
  else {
    website = webSettled.value;
    if (website && website.error) errors.push(`website: ${site}: ${website.outcome}: ${website.error}`);
  }

  return {
    enrichment: {
      domain_valid: dns?.valid ?? false,
      is_free_email: emailDomain ? isFreeEmailDomain(emailDomain) : false,
      website_live: website?.live ?? false,
      website_status_code: website?.status_code ?? null,
      website_title: website?.title ?? null,
      enrichment_errors: errors,
    },
    detail: {
      email_domain: emailDomain,
      email_dns: emailDomain ? (dns ? dnsStatus(dns.outcome) : "UNKNOWN") : "NOT_CHECKED",
      dns_result: dns?.outcome ?? null,
      website_domain: site,
      website_outcome: website?.outcome ?? null,
      website_final_url: website?.final_url ?? null,
    },
    dns,
    website,
    duration_ms: Date.now() - t0,
  };
}
