import { describe, expect, it } from "vitest";
import { extractLead, type ExtractDeps } from "../lib/pipeline/extract";
import { ProviderError, type ProviderFn, type ProviderResult } from "../lib/pipeline/providers";

const TEXT = "Hi, I'm Aarav from Northstar (northstar.ai), aarav@northstar.ai, budget $12k";
const VALID = JSON.stringify({
  contact_name: "Aarav",
  email: "aarav@northstar.ai",
  company_name: "Northstar",
  company_domain: "northstar.ai",
  intent: "SALES",
  urgency: "MEDIUM",
  budget: "$12k",
  summary: "Wants a workflow integration.",
  confidence_score: 0.9,
});

type Step = string | ProviderError | { delayMs: number };

/** Fake provider that plays back scripted responses and advances a fake clock. */
function scripted(steps: Step[], clock: { t: number }, calls: string[], name: string): ProviderFn {
  return async (messages, timeoutMs): Promise<ProviderResult> => {
    calls.push(`${name}:${messages.length > 2 ? "repair" : "initial"}`);
    const step = steps.shift();
    if (step === undefined) throw new Error(`${name}: unexpected call`);
    if (step instanceof ProviderError) throw step;
    if (typeof step === "object") {
      clock.t += Math.min(step.delayMs, timeoutMs);
      throw new ProviderError("timeout", "slow");
    }
    clock.t += 100;
    return { text: step, model: `${name}-model` };
  };
}

function setup(groqSteps: Step[], geminiSteps: Step[] = []) {
  const clock = { t: 0 };
  const calls: string[] = [];
  const deps: ExtractDeps = {
    now: () => clock.t,
    providers: {
      groq: scripted(groqSteps, clock, calls, "groq"),
      gemini: scripted(geminiSteps, clock, calls, "gemini"),
    },
  };
  return { deps, calls, clock };
}

describe("extractLead (D3 retry policy)", () => {
  it("succeeds on the first Groq call", async () => {
    const { deps, calls } = setup([VALID]);
    const r = await extractLead(TEXT, "email", deps);
    expect(r.ok).toBe(true);
    expect(r.provider).toBe("groq");
    expect(r.extracted.email).toBe("aarav@northstar.ai");
    expect(calls).toEqual(["groq:initial"]);
  });

  it("repairs malformed JSON on the same provider", async () => {
    const { deps, calls } = setup(["{not json", VALID]);
    const r = await extractLead(TEXT, "email", deps);
    expect(r.ok).toBe(true);
    expect(calls).toEqual(["groq:initial", "groq:repair"]);
    expect(r.attempts.map((a) => a.outcome)).toEqual(["invalid_json", "ok"]);
  });

  it("repairs a missing key, and accepts ```json fences", async () => {
    const missing = JSON.stringify({ ...JSON.parse(VALID), budget: undefined });
    const { deps } = setup([missing, "```json\n" + VALID + "\n```"]);
    const r = await extractLead(TEXT, "email", deps);
    expect(r.ok).toBe(true);
    expect(r.attempts[0].outcome).toBe("schema_invalid");
    expect(r.attempts[0].error).toMatch(/budget/);
  });

  it("gives up after one failed repair and does NOT switch provider", async () => {
    const { deps, calls } = setup(["garbage", '{"intent":"HOT"}']);
    const r = await extractLead(TEXT, "email", deps);
    expect(r.ok).toBe(false);
    expect(calls).toEqual(["groq:initial", "groq:repair"]);
    expect(r.extracted.intent).toBe("UNKNOWN");
    expect(r.extracted.confidence_score).toBe(0);
    expect(r.extracted.missing_fields).toHaveLength(5);
    expect(r.failure_reason).toMatch(/invalid after repair/);
  });

  it("treats Groq strict-mode json_validate_failed as a validation failure (repair, no switch)", async () => {
    const { deps, calls } = setup([new ProviderError("output_invalid", "json_validate_failed", 400, "{}"), VALID]);
    const r = await extractLead(TEXT, "email", deps);
    expect(r.ok).toBe(true);
    expect(calls).toEqual(["groq:initial", "groq:repair"]);
  });

  it("switches to Gemini once on 429", async () => {
    const { deps, calls } = setup([new ProviderError("rate_limited", "slow down", 429)], [VALID]);
    const r = await extractLead(TEXT, "email", deps);
    expect(r.ok).toBe(true);
    expect(r.provider).toBe("gemini");
    expect(calls).toEqual(["groq:initial", "gemini:initial"]);
  });

  it("switches on timeout, falls back safely if Gemini also fails", async () => {
    const { deps, calls } = setup(
      [{ delayMs: 99_999 }],
      [new ProviderError("server_error", "boom", 503)],
    );
    const r = await extractLead(TEXT, "email", deps);
    expect(r.ok).toBe(false);
    expect(calls).toEqual(["groq:initial", "gemini:initial"]);
    expect(r.attempts.map((a) => a.outcome)).toEqual(["timeout", "server_error"]);
    expect(r.failure_reason).toBe("gemini server_error (503)");
  });

  it("does not switch on a bad_request (our bug, not an outage)", async () => {
    const { deps, calls } = setup([new ProviderError("bad_request", "bad param", 400)]);
    const r = await extractLead(TEXT, "email", deps);
    expect(r.ok).toBe(false);
    expect(calls).toEqual(["groq:initial"]);
  });

  it("never exceeds 3 calls or the overall deadline", async () => {
    const { deps, calls, clock } = setup(
      ["bad", { delayMs: 8_000 }],
      [{ delayMs: 8_000 }],
    );
    const r = await extractLead(TEXT, "email", deps);
    expect(r.ok).toBe(false);
    expect(calls.length).toBeLessThanOrEqual(3);
    expect(clock.t).toBeLessThanOrEqual(24_000);
  });

  it("pace limiter: no Groq budget -> switches to Gemini without calling Groq", async () => {
    const { deps, calls } = setup([], [VALID]);
    const pace = async (provider: string) => {
      if (provider === "groq") throw new ProviderError("rate_limited", "local pace limit", undefined, undefined, 30_000);
      return { settle: async () => {} };
    };
    const r = await extractLead(TEXT, "email", { ...deps, pace });
    expect(r.ok).toBe(true);
    expect(calls).toEqual(["gemini:initial"]);
    expect(r.attempts[0]).toMatchObject({ provider: "groq", outcome: "rate_limited" });
  });

  it("no budget anywhere -> transient failure with the EARLIEST recovery across providers", async () => {
    const { deps } = setup([], []);
    const pace = async (provider: string) => {
      throw new ProviderError("rate_limited", "local pace limit", undefined, undefined, provider === "groq" ? 12_000 : 40_000);
    };
    const r = await extractLead(TEXT, "email", { ...deps, pace });
    // Found in a production load test: taking the longest wait (Gemini's daily
    // quota, ~20h) parked rows for hours although Groq recovered in a minute.
    expect(r).toMatchObject({ ok: false, transient: true, retry_after_ms: 12_000 });
  });

  it("output still invalid after repair is NOT transient (retrying later won't help)", async () => {
    const { deps } = setup(["garbage", "still garbage"]);
    expect(await extractLead(TEXT, "email", deps)).toMatchObject({ ok: false, transient: false });
  });

  it("settles the pace reservation with the provider's real token count", async () => {
    const settled: (number | undefined)[] = [];
    const clock = { t: 0 };
    const r = await extractLead(TEXT, "email", {
      now: () => clock.t,
      providers: { groq: async () => ({ text: VALID, model: "m", tokens: 1234 }), gemini: async () => ({ text: VALID, model: "m" }) },
      pace: async () => ({ settle: async (n) => void settled.push(n) }),
    });
    expect(r.attempts[0].tokens).toBe(1234);
    expect(settled).toEqual([1234]);
  });

  it("a provider failing without a retry hint makes the recovery time unknown (normal backoff)", async () => {
    const { deps } = setup([new ProviderError("server_error", "boom", 503)], [new ProviderError("rate_limited", "quota", 429, undefined, 72_000_000)]);
    const r = await extractLead(TEXT, "email", deps);
    expect(r).toMatchObject({ ok: false, transient: true });
    expect(r.retry_after_ms).toBeUndefined();
  });

  it("tells the pace limiter when the PROVIDER (not our ledger) returned 429", async () => {
    const rejected: (number | undefined)[] = [];
    const { deps } = setup([new ProviderError("rate_limited", "quota", 429, undefined, 72_000_000)], [VALID]);
    await extractLead(TEXT, "email", { ...deps, pace: async () => ({ settle: async () => {}, providerRejected: async (ms) => void rejected.push(ms) }) });
    expect(rejected).toEqual([72_000_000]);
  });
});
