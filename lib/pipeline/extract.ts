import { config } from "../config";
import { postprocess } from "./postprocess";
import { buildMessages } from "./prompt";
import { defaultProviders, ProviderError, type ProviderFn, type ProviderName } from "./providers";
import { LlmOutputSchema, SAFE_FALLBACK, type ExtractedLead } from "./schema";

export type AttemptOutcome =
  | "ok"
  | "invalid_json"
  | "schema_invalid"
  | ProviderError["kind"];

/** One LLM call, as recorded in the audit trace. */
export type Attempt = {
  provider: ProviderName;
  model: string | null;
  kind: "initial" | "repair";
  outcome: AttemptOutcome;
  http_status?: number;
  error?: string;
  duration_ms: number;
};

export type ExtractionResult = {
  ok: boolean;
  extracted: ExtractedLead;
  provider: ProviderName | null;
  attempts: Attempt[];
  /** Fields the code nulled, derived or clamped after the model answered. */
  corrections: string[];
  /** Why we fell back to SAFE_FALLBACK (only when ok === false). */
  failure_reason?: string;
};

export type ExtractDeps = {
  providers: Record<ProviderName, ProviderFn>;
  now: () => number;
};

const defaultDeps: ExtractDeps = { providers: defaultProviders, now: Date.now };

function parseJson(text: string): unknown {
  // Tolerate ```json fences; anything else malformed is a real failure.
  const stripped = text.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
  return JSON.parse(stripped);
}

/**
 * D3 policy:
 *  - Start on Groq. At most `maxCalls` LLM calls and `deadlineMs` in total.
 *  - Invalid JSON / schema failure -> one repair attempt on the same provider
 *    (with the validation errors). A second invalid answer -> give up.
 *    Validation failures never switch provider.
 *  - Provider failure (429, 5xx, timeout, network, auth) -> switch to Gemini once.
 *  - Anything left over -> SAFE_FALLBACK, ok: false. Never throws.
 */
export async function extractLead(
  rawText: string,
  source: string,
  deps: ExtractDeps = defaultDeps,
): Promise<ExtractionResult> {
  const { maxCalls, deadlineMs, callTimeoutMs, minCallMs, maxInputChars } = config.llm;
  const input = rawText.slice(0, maxInputChars);
  const start = deps.now();
  const attempts: Attempt[] = [];

  let provider: ProviderName = "groq";
  let switched = false;
  let repair: { previous: string; errors: string } | null = null;
  const repaired = new Set<ProviderName>();
  let failure_reason = "attempt limit reached";

  while (attempts.length < maxCalls) {
    const remaining = deadlineMs - (deps.now() - start);
    if (remaining < minCallMs) {
      failure_reason = "extraction deadline exceeded";
      break;
    }
    const t0 = deps.now();
    const kind = repair ? "repair" : "initial";
    const record = (a: Omit<Attempt, "provider" | "kind" | "duration_ms">) =>
      attempts.push({ provider, kind, duration_ms: deps.now() - t0, ...a });

    let rawOutput: string;
    let model: string | null = null;
    try {
      const res = await deps.providers[provider](
        buildMessages(input, source, repair),
        Math.min(callTimeoutMs, remaining),
      );
      rawOutput = res.text;
      model = res.model;
    } catch (err) {
      const e =
        err instanceof ProviderError ? err : new ProviderError("network", (err as Error).message);

      if (e.kind === "output_invalid") {
        // Model produced schema-breaking output: a validation failure, not an outage.
        record({ model, outcome: "output_invalid", http_status: e.status, error: e.message });
        if (repaired.has(provider)) {
          failure_reason = `${provider} output invalid after repair`;
          break;
        }
        repaired.add(provider);
        repair = { previous: e.output ?? "", errors: e.message };
        continue;
      }

      record({ model, outcome: e.kind, http_status: e.status, error: e.message });
      if (e.switchable && !switched) {
        provider = "gemini";
        switched = true;
        repair = null; // fresh start on the new provider
        continue;
      }
      failure_reason = `${provider} ${e.kind}${e.status ? ` (${e.status})` : ""}`;
      break;
    }

    // Validate the answer in code; never trust raw model output.
    let errors: string;
    let outcome: AttemptOutcome;
    try {
      const parsed = LlmOutputSchema.safeParse(parseJson(rawOutput));
      if (parsed.success) {
        record({ model, outcome: "ok" });
        const { extracted, corrections } = postprocess(parsed.data, input);
        return { ok: true, extracted, provider, attempts, corrections };
      }
      outcome = "schema_invalid";
      errors = parsed.error.issues
        .map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`)
        .join("\n");
    } catch (err) {
      outcome = "invalid_json";
      errors = `Invalid JSON: ${(err as Error).message}`;
    }

    record({ model, outcome, error: errors.slice(0, 500) });
    if (repaired.has(provider)) {
      failure_reason = `${provider} output invalid after repair`;
      break;
    }
    repaired.add(provider);
    repair = { previous: rawOutput, errors };
  }

  return {
    ok: false,
    extracted: { ...SAFE_FALLBACK, missing_fields: [...SAFE_FALLBACK.missing_fields] },
    provider: null,
    attempts,
    corrections: [],
    failure_reason,
  };
}
