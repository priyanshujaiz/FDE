import { config } from "../config";
import type { DnsStatus, Enrichment, EnrichmentDetail } from "../enrich";
import type { WebsiteOutcome } from "../enrich/website";
import type { ExtractedLead, Intent } from "./schema";

export type RoutedStatus = "AUTO_QUALIFIED" | "NEEDS_REVIEW" | "REJECTED";

export type RouteInput = {
  rawText: string;
  extractionOk: boolean;
  extractionFailure?: string | null;
  extracted: ExtractedLead;
  /** null when enrichment was skipped (extraction failed / no letters). */
  enrichment: Enrichment | null;
  detail: EnrichmentDetail | null;
};

/** Structured result of every check; stored separately from the prose reasons. */
export type RoutingChecks = {
  has_letters: boolean;
  extraction_ok: boolean;
  intent: Intent;
  intent_eligible: boolean;
  confidence: number;
  confidence_ok: boolean;
  email_present: boolean;
  free_email: boolean;
  email_dns: DnsStatus;
  website_live: boolean;
  website_matches_email_domain: boolean;
  identity_path: "email_mx" | "website_fallback" | null;
  identity_ok: boolean;
  /** The company domain resolves into private/reserved address space (SSRF guard). */
  website_blocked: boolean;
};

export type RouteRule =
  | "no_letters"
  | "extraction_failed"
  | "spam"
  | "no_actionable_request"
  | "qualified"
  | "needs_review";

export type RouteResult = {
  status: RoutedStatus;
  rule: RouteRule;
  reasons: string[];
  checks: RoutingChecks;
};

export const hasLetters = (text: string) => /\p{L}/u.test(text);

const bare = (d: string) => d.toLowerCase().replace(/\.$/, "").replace(/^www\./, "");
const fmt = (n: number) => n.toFixed(2);

const WEBSITE_REASON: Record<WebsiteOutcome, string> = {
  ok: "not live",
  redirected_off_domain: "redirected off-domain",
  parked: "domain parked or for sale",
  timeout: "timed out",
  blocked: "blocked by SSRF guard",
  dns_error: "host not found",
  connect_error: "connection failed",
  tls_error: "TLS error",
  too_many_redirects: "too many redirects",
  error: "request failed",
};

const DNS_INVALID_REASON: Record<string, string> = {
  nxdomain: "Email domain does not exist",
  no_mx: "Email domain has no MX records",
  null_mx: "Email domain does not accept email (null MX)",
};

/**
 * Deterministic triage. Pure: same input -> same output, no I/O, no clock.
 *
 * Order matters (R3): technical/rejection rules run before qualification so a
 * SPAM or UNKNOWN lead can never fall through to AUTO_QUALIFIED. Rejection is
 * deliberately conservative; anything uncertain goes to NEEDS_REVIEW with
 * EVERY failed check listed, not just the first.
 */
export function route(input: RouteInput): RouteResult {
  const { qualifyConfidence, spamRejectConfidence } = config.routing;
  const e = input.extracted;
  const en = input.enrichment;
  const d = input.detail;

  const emailDomain = d?.email_domain ?? e.email?.split("@")[1]?.toLowerCase() ?? null;
  const emailPresent = !!e.email;
  const freeEmail = en?.is_free_email ?? false;
  const emailDns: DnsStatus = d?.email_dns ?? "NOT_CHECKED";
  const websiteLive = en?.website_live ?? false;
  // R1: a company domain from the text only counts if it IS the sender's email domain.
  const websiteMatches = !!(emailDomain && d?.website_domain && bare(emailDomain) === bare(d.website_domain));
  const businessEmail = emailPresent && !freeEmail;

  let identityPath: RoutingChecks["identity_path"] = null;
  if (businessEmail && emailDns === "VALID") identityPath = "email_mx";
  // R2: website fallback only when DNS was inconclusive, never when it said INVALID.
  else if (businessEmail && emailDns === "UNKNOWN" && websiteMatches && websiteLive) identityPath = "website_fallback";

  const checks: RoutingChecks = {
    has_letters: hasLetters(input.rawText),
    extraction_ok: input.extractionOk,
    intent: e.intent,
    intent_eligible: e.intent === "SALES" || e.intent === "PARTNERSHIP",
    confidence: e.confidence_score,
    confidence_ok: e.confidence_score >= qualifyConfidence,
    email_present: emailPresent,
    free_email: freeEmail,
    email_dns: emailDns,
    website_live: websiteLive,
    website_matches_email_domain: websiteMatches,
    identity_path: identityPath,
    identity_ok: identityPath !== null,
    website_blocked: d?.website_outcome === "blocked",
  };
  const out = (status: RoutedStatus, rule: RouteRule, reasons: string[]): RouteResult => ({
    status,
    rule,
    reasons,
    checks,
  });

  // 1. Rejections / technical outcomes first.
  if (!checks.has_letters) {
    return out("REJECTED", "no_letters", ["Input contains no alphabetic characters"]);
  }
  if (!input.extractionOk) {
    const why = input.extractionFailure ? ` (${input.extractionFailure})` : "";
    return out("NEEDS_REVIEW", "extraction_failed", [`LLM unavailable${why}`]);
  }
  if (e.intent === "SPAM" && e.confidence_score >= spamRejectConfidence) {
    return out("REJECTED", "spam", [`Spam (confidence ${fmt(e.confidence_score)})`]);
  }
  if (e.intent === "UNKNOWN" && !emailPresent) {
    return out("REJECTED", "no_actionable_request", ["No actionable request"]);
  }

  // 2. Qualification: collect every failed check.
  const reasons: string[] = [];
  if (e.intent === "SUPPORT") reasons.push("SUPPORT request");
  else if (e.intent === "SPAM") {
    reasons.push(`Possible spam (confidence ${fmt(e.confidence_score)} is below the ${fmt(spamRejectConfidence)} rejection threshold)`);
  } else if (e.intent === "UNKNOWN") reasons.push("Intent unclear");

  if (!checks.confidence_ok) {
    reasons.push(`Confidence ${fmt(e.confidence_score)} is below the required ${fmt(qualifyConfidence)}`);
  }

  if (!emailPresent) reasons.push("No email address");
  else if (freeEmail) reasons.push(`Free email domain (${emailDomain})`);
  else if (!checks.identity_ok) {
    if (emailDns === "INVALID") {
      reasons.push(`${DNS_INVALID_REASON[d?.dns_result ?? ""] ?? "Email domain is invalid"} (${emailDomain})`);
    } else if (emailDns === "UNKNOWN") {
      reasons.push(`Email domain could not be verified (DNS ${d?.dns_result ?? "error"})`);
      if (!websiteMatches) {
        reasons.push(
          d?.website_domain
            ? `Company website (${d.website_domain}) does not match email domain (${emailDomain})`
            : "No company website on the email domain to fall back on",
        );
      }
    } else {
      reasons.push("Email domain not checked");
    }
  }

  // A legitimate company website never resolves to 127.0.0.1 / 10.x / cloud
  // metadata. Found by the adversarial suite: such a lead (with MX via a wildcard
  // DNS service like nip.io) was AUTO_QUALIFIED even though its site was blocked.
  if (checks.website_blocked) reasons.push("Company domain resolves to a private or reserved address");

  // Website context for the reviewer whenever identity wasn't established.
  if (!checks.identity_ok && d?.website_outcome && d.website_outcome !== "blocked" && !websiteLive) {
    const status = en?.website_status_code;
    const why =
      d.website_outcome === "ok" && status ? `HTTP ${status}` : WEBSITE_REASON[d.website_outcome];
    reasons.push(`Website not verified: ${why}`);
  }

  if (reasons.length === 0) {
    return out("AUTO_QUALIFIED", "qualified", [
      `${e.intent} intent`,
      `Confidence ${fmt(e.confidence_score)}`,
      identityPath === "email_mx"
        ? `Verified business email (MX on ${emailDomain})`
        : `Live company website on the email domain (${emailDomain}); MX check inconclusive`,
    ]);
  }
  return out("NEEDS_REVIEW", "needs_review", reasons);
}
