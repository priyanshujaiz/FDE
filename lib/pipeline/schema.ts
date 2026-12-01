import { z } from "zod";

export const INTENTS = ["SALES", "PARTNERSHIP", "SUPPORT", "SPAM", "UNKNOWN"] as const;
export const URGENCIES = ["HIGH", "MEDIUM", "LOW"] as const;
export const NULLABLE_FIELDS = [
  "contact_name",
  "email",
  "company_name",
  "company_domain",
  "budget",
] as const;

// Placeholder strings models use instead of a real null.
const NULLISH = /^(null|none|nil|n\/?a|unknown|not (provided|specified|mentioned|available)|-+)$/i;

const nullableString = z.preprocess((v) => {
  if (typeof v !== "string") return v;
  const t = v.trim();
  return t === "" || NULLISH.test(t) ? null : t;
}, z.string().max(500).nullable());

// Accept "sales" / " Sales " but nothing outside the enum.
const upperEnum = <T extends readonly [string, ...string[]]>(values: T) =>
  z.preprocess((v) => (typeof v === "string" ? v.trim().toUpperCase() : v), z.enum(values));

/**
 * Shape we accept from the LLM. Every key is required (a missing key is a
 * validation failure that triggers the repair retry); `missing_fields` is NOT
 * taken from the model, we compute it in code.
 */
export const LlmOutputSchema = z.object({
  contact_name: nullableString,
  email: nullableString,
  company_name: nullableString,
  company_domain: nullableString,
  intent: upperEnum(INTENTS),
  urgency: upperEnum(URGENCIES),
  budget: nullableString,
  summary: z.string().trim().min(1).max(1000),
  confidence_score: z.preprocess(
    (v) => (typeof v === "string" && v.trim() !== "" ? Number(v) : v),
    z.number().finite(),
  ),
});
export type LlmOutput = z.infer<typeof LlmOutputSchema>;

export type Intent = (typeof INTENTS)[number];
export type Urgency = (typeof URGENCIES)[number];
export type NullableField = (typeof NULLABLE_FIELDS)[number];

/** Final, code-verified extraction stored on the lead and returned by the API. */
export type ExtractedLead = {
  contact_name: string | null;
  email: string | null;
  company_name: string | null;
  company_domain: string | null;
  intent: Intent;
  urgency: Urgency;
  budget: string | null;
  summary: string;
  confidence_score: number;
  missing_fields: NullableField[];
};

/** Used when every LLM attempt fails. The lead is kept and routed to review. */
export const SAFE_FALLBACK: ExtractedLead = {
  contact_name: null,
  email: null,
  company_name: null,
  company_domain: null,
  intent: "UNKNOWN",
  urgency: "LOW",
  budget: null,
  summary: "Automatic extraction failed; manual review required.",
  confidence_score: 0,
  missing_fields: [...NULLABLE_FIELDS],
};

/** JSON Schema sent to Groq (strict structured output). Mirrors LlmOutputSchema. */
const str = { type: ["string", "null"] };
export const LLM_JSON_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: [
    "contact_name", "email", "company_name", "company_domain",
    "intent", "urgency", "budget", "summary", "confidence_score",
  ],
  properties: {
    contact_name: str,
    email: str,
    company_name: str,
    company_domain: str,
    intent: { type: "string", enum: [...INTENTS] },
    urgency: { type: "string", enum: [...URGENCIES] },
    budget: str,
    summary: { type: "string" },
    confidence_score: { type: "number" },
  },
} as const;

/** Same schema in Gemini's OpenAPI-subset format. */
const gStr = { type: "STRING", nullable: true };
export const GEMINI_RESPONSE_SCHEMA = {
  type: "OBJECT",
  required: LLM_JSON_SCHEMA.required,
  properties: {
    contact_name: gStr,
    email: gStr,
    company_name: gStr,
    company_domain: gStr,
    intent: { type: "STRING", enum: [...INTENTS] },
    urgency: { type: "STRING", enum: [...URGENCIES] },
    budget: gStr,
    summary: { type: "STRING" },
    confidence_score: { type: "NUMBER" },
  },
} as const;
