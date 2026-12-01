import { isFreeEmailDomain } from "../free-email-domains";
import type { ExtractedLead } from "../pipeline/schema";
import { lookupMxCached, type MxResult } from "./dns";
import { checkWebsiteCached, type WebsiteResult } from "./website";

/** Exactly the `enrichment` object from the PS response contract. */
export type Enrichment = {
  domain_valid: boolean;
  is_free_email: boolean;
  website_live: boolean;
  website_status_code: number | null;
  website_title: string | null;
  enrichment_errors: string[];
};

/** Enrichment plus the raw lookup details for the audit trace. */
export type EnrichmentResult = {
  enrichment: Enrichment;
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
  const emailDomain = extracted.email?.split("@")[1]?.toLowerCase() || null;
  const site = extracted.company_domain?.toLowerCase() || null;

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
    dns,
    website,
    duration_ms: Date.now() - t0,
  };
}
