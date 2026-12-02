import { config } from "../config";
import { estimateTokens, type PaceFn, type PaceTicket } from "../llm/pace-types";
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
  /** Provider-reported total tokens (prompt + completion + reasoning). */
  tokens?: number;
  retry_after_ms?: number;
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
  /** ok === false because of an outage / rate limit / deadline (worth retrying later),
   *  as opposed to output that stayed invalid after repair or a bad request. */
  transient?: boolean;
  /** Longest wait any provider (or the pace limiter) asked for. */
  retry_after_ms?: number;
};

export type ExtractDeps = {
  providers: Record<ProviderName, ProviderFn>;
  now: () => number;
  /** Shared LLM budget (lib/llm/pace.ts). Omitted in unit tests. */
  pace?: PaceFn;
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
  let transient = true; // deadline / attempt limit are transient
  // When can ANY provider take this call again? Earliest hint wins; a provider
  // that failed without a hint means "unknown" (normal backoff applies).
  const recovery = new Map<ProviderName, number | undefined>();

  while (attempts.length < maxCalls) {
    const remaining = deadlineMs - (deps.now() - start);
    if (remaining < minCallMs) {
      failure_reason = "extraction deadline exceeded";
      transient = true;
      break;
    }
    const t0 = deps.now();
    const kind = repair ? "repair" : "initial";
    const record = (a: Omit<Attempt, "provider" | "kind" | "duration_ms">) =>
      attempts.push({ provider, kind, duration_ms: deps.now() - t0, ...a });

    let rawOutput: string;
    let model: string | null = null;
    let tokens: number | undefined;
    let ticket: PaceTicket | null = null;
    try {
      const messages = buildMessages(input, source, repair);
      if (deps.pace) {
        // Wait for shared budget only while there is still time for a call afterwards.
        const chars = messages.reduce((n, m) => n + m.content.length, 0);
        ticket = await deps.pace(provider, estimateTokens(chars), Math.max(0, remaining - minCallMs));
      }
      const left = deadlineMs - (deps.now() - start);
      if (left < minCallMs) throw new ProviderError("timeout", "no time left after waiting for LLM budget");
      const res = await deps.providers[provider](messages, Math.min(callTimeoutMs, left));
      rawOutput = res.text;
      model = res.model;
      tokens = res.tokens;
      await ticket?.settle(tokens);
    } catch (err) {
      const e =
        err instanceof ProviderError ? err : new ProviderError("network", (err as Error).message);
      // Rejected calls consumed no tokens; a timeout may have, so keep the estimate.
      await ticket?.settle(e.kind === "timeout" ? undefined : 0);
      if (e.kind === "rate_limited" && e.status === 429) await ticket?.providerRejected?.(e.retryAfterMs);
      if (e.switchable) recovery.set(provider, e.retryAfterMs);

      if (e.kind === "output_invalid") {
        // Model produced schema-breaking output: a validation failure, not an outage.
        record({ model, outcome: "output_invalid", http_status: e.status, error: e.message });
        if (repaired.has(provider)) {
          failure_reason = `${provider} output invalid after repair`;
          transient = false;
          break;
        }
        repaired.add(provider);
        repair = { previous: e.output ?? "", errors: e.message };
        continue;
      }

      record({ model, outcome: e.kind, http_status: e.status, error: e.message, retry_after_ms: e.retryAfterMs });
      if (e.switchable && !switched) {
        provider = "gemini";
        switched = true;
        repair = null; // fresh start on the new provider
        continue;
      }
      failure_reason = `${provider} ${e.kind}${e.status ? ` (${e.status})` : ""}`;
      transient = e.switchable; // outage / rate limit / auth vs. our own bad request
      break;
    }

    // Validate the answer in code; never trust raw model output.
    let errors: string;
    let outcome: AttemptOutcome;
    try {
      const parsed = LlmOutputSchema.safeParse(parseJson(rawOutput));
      if (parsed.success) {
        record({ model, outcome: "ok", tokens });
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

    record({ model, outcome, error: errors.slice(0, 500), tokens });
    if (repaired.has(provider)) {
      failure_reason = `${provider} output invalid after repair`;
      transient = false;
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
    transient,
    retry_after_ms:
      recovery.size > 0 && [...recovery.values()].every((v) => v !== undefined)
        ? Math.min(...([...recovery.values()] as number[]))
        : undefined,
  };
}
