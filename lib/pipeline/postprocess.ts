import { isFreeEmailDomain } from "../free-email-domains";
import { NULLABLE_FIELDS, type ExtractedLead, type LlmOutput } from "./schema";

import { domainToASCII } from "node:url";

const LOCAL_PART_RE = /^[a-z0-9._%+-]+$/i;
// ASCII hostname; the TLD may be letters or punycode (xn--p1ai).
const DOMAIN_RE = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+([a-z]{2,63}|xn--[a-z0-9-]{1,59})$/;

/** G2: "münchen.de" -> "xn--mnchen-3ya.de"; null if it isn't a valid hostname. */
export function toAsciiDomain(domain: string): string | null {
  const ascii = domainToASCII(domain.trim().toLowerCase());
  return ascii && DOMAIN_RE.test(ascii) ? ascii : null;
}

function isValidEmail(email: string): boolean {
  const at = email.lastIndexOf("@");
  return at > 0 && LOCAL_PART_RE.test(email.slice(0, at)) && toAsciiDomain(email.slice(at + 1)) !== null;
}

// G1: only these explicit obfuscations are recognised (not free text guessing).
const AT = String.raw`\s*(?:\[\s*at\s*\]|\(\s*at\s*\)|\{\s*at\s*\})\s*|\s+at\s+`;
const DOT = String.raw`\s*(?:\[\s*dot\s*\]|\(\s*dot\s*\)|\{\s*dot\s*\})\s*|\s+dot\s+`;
const OBFUSCATED_EMAIL = new RegExp(String.raw`([\p{L}\p{N}._%+-]+)(?:${AT})([\p{L}\p{N}-]+(?:(?:${DOT}|\.)[\p{L}\p{N}-]+)+)`, "giu");
const DOT_TOKEN = new RegExp(DOT, "giu");

/** "jane at acme dot com" / "jane [at] acme [dot] com" -> "jane@acme.com". Used on a COPY for grounding only. */
export function deobfuscateEmails(text: string): string {
  return text.replace(OBFUSCATED_EMAIL, (_m, local: string, domain: string) => `${local}@${domain.replace(DOT_TOKEN, ".")}`);
}

// When the model "finds" a value that isn't in the text, we no longer trust its
// overall judgement as much, so confidence is capped (sends the lead to review).
const HALLUCINATION_CONFIDENCE_CAP = 0.5;

/** "https://www.Acme.io/about?x=1" -> "acme.io"; returns null if not a domain. */
export function normalizeDomain(input: string): string | null {
  let d = input.trim().toLowerCase();
  d = d.replace(/^[a-z][a-z0-9+.-]*:\/\//, ""); // scheme
  d = d.split(/[/?#]/, 1)[0]; // path, query, fragment
  d = d.replace(/^[^@]*@/, ""); // userinfo / pasted email
  d = d.replace(/:\d+$/, ""); // port
  d = d.replace(/^www\./, "").replace(/\.$/, "").normalize("NFC");
  // Keep the readable (Unicode) form; validity is judged on the ASCII form (G2).
  return toAsciiDomain(d) ? d : null;
}

/** True if at least one meaningful token of `value` occurs in the source text. */
function grounded(value: string, haystack: string): boolean {
  const tokens = value
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((t) => t.length >= 2);
  if (tokens.length === 0) return false;
  return tokens.some((t) => haystack.includes(t));
}

/**
 * Turns schema-valid LLM output into an ExtractedLead we can trust:
 * every email/domain/name/budget must be traceable to the raw text,
 * missing_fields is recomputed, confidence is clamped.
 */
export function postprocess(
  out: LlmOutput,
  rawText: string,
): { extracted: ExtractedLead; corrections: string[] } {
  const corrections: string[] = [];
  // Grounding text: the input plus a de-obfuscated copy (G1). The stored input is untouched.
  const normalized = rawText.normalize("NFC");
  const haystack = `${normalized}\n${deobfuscateEmails(normalized)}`.toLowerCase();
  let hallucinated = false;

  const drop = (field: string, why: string, isHallucination = true) => {
    corrections.push(`${field}: ${why}`);
    if (isHallucination) hallucinated = true;
    return null;
  };

  // email: well-formed and literally present in the text
  let email = out.email?.normalize("NFC").toLowerCase() ?? null;
  if (email && !isValidEmail(email)) email = drop("email", "not a valid address", false);
  if (email && !haystack.includes(email)) email = drop("email", "not found in input");
  const emailDomain = email ? email.split("@")[1] : null;

  // company_domain: valid hostname, present in text or equal to the email domain
  let domain = out.company_domain ? normalizeDomain(out.company_domain) : null;
  if (out.company_domain && !domain) drop("company_domain", "not a valid domain", false);
  if (domain && isFreeEmailDomain(domain)) {
    domain = drop("company_domain", `${domain} is a free email provider, not a company`, false);
  }
  if (domain && !haystack.includes(domain) && domain !== emailDomain) {
    domain = drop("company_domain", "not found in input");
  }
  if (!domain && emailDomain && !isFreeEmailDomain(emailDomain)) {
    domain = emailDomain;
    corrections.push("company_domain: derived from business email domain");
  }

  const contact_name =
    out.contact_name && !grounded(out.contact_name, haystack)
      ? drop("contact_name", "not found in input")
      : out.contact_name;

  const company_name =
    out.company_name && !grounded(out.company_name, haystack)
      ? drop("company_name", "not found in input")
      : out.company_name;

  // budget: every number in it must appear in the text as a whole number
  // ("50,000" must not match inside "12,000"; thousands separators ignored).
  let budget = out.budget;
  if (budget) {
    const nums = budget.replace(/,/g, "").match(/\d+(\.\d+)?/g);
    const textNums = haystack.replace(/(\d),(?=\d)/g, "$1");
    const present = (n: string) => new RegExp(`(?<![\\d.])${n.replace(".", "\\.")}(?![\\d])`).test(textNums);
    if (nums && !nums.every(present)) {
      budget = drop("budget", "amount not found in input");
    }
  }

  let confidence = Math.min(1, Math.max(0, out.confidence_score));
  if (confidence !== out.confidence_score) {
    corrections.push(`confidence_score: clamped from ${out.confidence_score}`);
  }
  if (hallucinated && confidence > HALLUCINATION_CONFIDENCE_CAP) {
    corrections.push(`confidence_score: capped at ${HALLUCINATION_CONFIDENCE_CAP} (hallucinated fields)`);
    confidence = HALLUCINATION_CONFIDENCE_CAP;
  }
  confidence = Math.round(confidence * 100) / 100;

  const values = { contact_name, email, company_name, company_domain: domain, budget };
  const missing_fields = NULLABLE_FIELDS.filter((f) => values[f] == null);

  return {
    extracted: {
      ...values,
      intent: out.intent,
      urgency: out.urgency,
      summary: out.summary,
      confidence_score: confidence,
      missing_fields,
    },
    corrections,
  };
}
