// Tunable limits. Free-tier quotas change, so everything is overridable by env.
const num = (v: string | undefined, d: number) => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : d;
};

export const config = {
  llm: {
    groqModel: process.env.GROQ_MODEL || "openai/gpt-oss-120b",
    geminiModel: process.env.GEMINI_MODEL || "gemini-3.5-flash",
    callTimeoutMs: num(process.env.LLM_CALL_TIMEOUT_MS, 8_000),
    deadlineMs: num(process.env.LLM_DEADLINE_MS, 24_000),
    maxCalls: 3, // initial + repair + one provider switch; see D3
    minCallMs: 1_500, // don't start a call with less time than this left
    maxInputChars: 8_000,
    // A provider 429 asking us to wait longer than this is a quota exhaustion:
    // the provider is put on cooldown instead of being called every minute.
    cooldownThresholdMs: 2 * 60_000,
    // Shared pace limits per provider (P2). Groq TPM/RPD verified from its
    // x-ratelimit-* response headers on 2026-12-02 (8000 TPM, 1000 RPD); RPM is
    // Groq's documented value. Gemini RPD verified from a 429's QuotaFailure
    // (quotaValue 20 requests/day on the free tier, 2026-12-02); RPM conservative.
    limits: {
      groq: {
        rpm: num(process.env.GROQ_RPM, 30),
        tpm: num(process.env.GROQ_TPM, 8_000),
        rpd: num(process.env.GROQ_RPD, 1_000),
      },
      gemini: {
        rpm: num(process.env.GEMINI_RPM, 5),
        tpm: num(process.env.GEMINI_TPM, 250_000),
        rpd: num(process.env.GEMINI_RPD, 20),
      },
    },
  },
  enrich: {
    dnsTimeoutMs: num(process.env.DNS_TIMEOUT_MS, 3_000),
    dnsAttempts: 2, // only transient DNS failures are retried
    httpDeadlineMs: num(process.env.HTTP_DEADLINE_MS, 5_000), // total, incl. redirects
    maxRedirects: 3,
    maxBodyBytes: 256 * 1024,
    userAgent: "LeadTriageBot/1.0",
    cacheOkMs: 10 * 60_000,
    cacheFailMs: 60_000,
  },
  routing: {
    qualifyConfidence: num(process.env.QUALIFY_CONFIDENCE, 0.75),
    spamRejectConfidence: num(process.env.SPAM_REJECT_CONFIDENCE, 0.6),
  },
  api: {
    maxBodyBytes: 20 * 1024,
    maxRawTextChars: 5_000,
    maxExternalIdChars: 200,
    rateLimitPerMinute: num(process.env.INGEST_RATE_LIMIT_PER_MIN, 10),
  },
  batch: {
    maxFileBytes: 1024 * 1024,
    maxRows: 100,
    uploadsPerHour: num(process.env.CSV_UPLOADS_PER_HOUR, 5),
    maxActiveBatches: num(process.env.MAX_ACTIVE_BATCHES, 2),
    concurrency: 3,
    maxAttempts: 3,
    backoffMs: [10_000, 30_000, 90_000],
    rowLeaseMs: 120_000,
    driverLeaseMs: 60_000,
    // A processing batch with no activity for this long no longer holds an
    // active slot (its driver died and nobody has the batch open).
    staleAfterMs: 10 * 60_000,
  },
  pipeline: {
    // A PROCESSING lead whose lease is older than this is treated as crashed and
    // may be re-claimed. > LLM deadline (24s) + enrichment + webhook, < Vercel 300s.
    leaseMs: num(process.env.PROCESSING_LEASE_MS, 90_000),
  },
};
