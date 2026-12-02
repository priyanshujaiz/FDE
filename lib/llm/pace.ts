import { sql } from "drizzle-orm";
import { config } from "../config";
import { db } from "../db/client";
import { ProviderError, type ProviderName } from "../pipeline/providers";
import type { PaceFn } from "./pace-types";

/**
 * Shared LLM pace limiter (P2). Every LLM call from any channel and any
 * serverless instance reserves budget here before calling the provider:
 * one request + an estimated token count in the current minute window.
 *
 * One SQL statement does the whole check-and-reserve, so concurrent callers
 * can't both take the last slot:
 *   - per-day request cap (RPD) checked in a CTE,
 *   - per-minute RPM and TPM checked in the upsert's WHERE.
 * After the call, settle() corrects the estimate with the provider's real
 * token usage. A fixed one-minute window is an approximation of the
 * provider's own (rolling) limits, so provider 429s are still handled.
 */

export type { PaceFn, PaceTicket } from "./pace-types";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Provider cooldown. Our ledger only knows the limits we configure; a provider
 * may enforce a lower one (Gemini's free tier turned out to be 20/day). When a
 * provider's 429 says "retry in hours", we stop calling it until then instead
 * of wasting a request every minute. Stored in `settings` so every instance sees it.
 */
async function cooldownMs(provider: ProviderName): Promise<number> {
  const { rows } = await db.execute<{ ms: number }>(sql`
    select greatest(0, extract(epoch from ((value->>'until')::timestamptz - now())) * 1000)::bigint as ms
    from settings where key = ${`llm_cooldown:${provider}`}`);
  return Number(rows[0]?.ms ?? 0);
}

async function startCooldown(provider: ProviderName, ms: number) {
  const value = { until: new Date(Date.now() + ms).toISOString(), reason: "provider reported quota exhausted" };
  await db.execute(sql`
    insert into settings (key, value, updated_at) values (${`llm_cooldown:${provider}`}, ${JSON.stringify(value)}::jsonb, now())
    on conflict (key) do update set value = excluded.value, updated_at = now()`);
  console.warn(`[pace] ${provider} on cooldown for ${Math.round(ms / 60000)} min (provider 429)`);
}

async function tryReserve(provider: ProviderName, est: number) {
  // G6: occasionally prune old windows; only today's rows matter for the caps.
  if (Math.random() < 0.02) {
    db.execute(sql`delete from llm_usage where window_start < now() - interval '2 days'`).catch((e) =>
      console.error("[pace] prune failed", e),
    );
  }
  const { rpm, tpm, rpd } = config.llm.limits[provider];
  const { rows } = await db.execute<{ window_start: string }>(sql`
    with today as (
      select coalesce(sum(requests), 0) as n from llm_usage
      where provider = ${provider} and window_start >= date_trunc('day', now())
    )
    insert into llm_usage (provider, window_start, requests, tokens)
    select ${provider}, date_trunc('minute', now()), 1, ${est}
    where (select n from today) < ${rpd}
    on conflict (provider, window_start) do update
      set requests = llm_usage.requests + 1, tokens = llm_usage.tokens + excluded.tokens
      where llm_usage.requests + 1 <= ${rpm} and llm_usage.tokens + excluded.tokens <= ${tpm}
    returning window_start`);
  return rows[0]?.window_start ?? null;
}

/** Why a provider has no budget right now, and when it frees up. */
export async function budgetState(provider: ProviderName) {
  const { rpm, tpm, rpd } = config.llm.limits[provider];
  const cooling = await cooldownMs(provider);
  const { rows } = await db.execute<{ minute_requests: number; minute_tokens: number; day_requests: number; reset_minute_ms: number; reset_day_ms: number }>(sql`
    select
      coalesce((select requests from llm_usage where provider = ${provider} and window_start = date_trunc('minute', now())), 0)::int as minute_requests,
      coalesce((select tokens from llm_usage where provider = ${provider} and window_start = date_trunc('minute', now())), 0)::int as minute_tokens,
      coalesce((select sum(requests) from llm_usage where provider = ${provider} and window_start >= date_trunc('day', now())), 0)::int as day_requests,
      ceil(extract(epoch from (date_trunc('minute', now()) + interval '1 minute' - now())) * 1000)::int as reset_minute_ms,
      ceil(extract(epoch from (date_trunc('day', now()) + interval '1 day' - now())) * 1000)::int as reset_day_ms`);
  const r = rows[0];
  const dayExhausted = r.day_requests >= rpd || cooling > 0;
  const minuteExhausted = r.minute_requests >= rpm || r.minute_tokens >= tpm * 0.9;
  return {
    provider,
    available: !dayExhausted && !minuteExhausted,
    dailyExhausted: dayExhausted,
    resetInMs: cooling > 0 ? cooling : dayExhausted ? r.reset_day_ms : minuteExhausted ? r.reset_minute_ms : 0,
    reason: cooling > 0 ? "provider reported its quota exhausted" : dayExhausted ? "daily request cap" : minuteExhausted ? "per-minute request/token budget" : null,
    usage: { minute_requests: r.minute_requests, minute_tokens: r.minute_tokens, day_requests: r.day_requests },
    limits: { rpm, tpm, rpd },
  };
}

export const dbPace: PaceFn = async (provider, est, maxWaitMs) => {
  const deadline = Date.now() + maxWaitMs;
  const cooling = await cooldownMs(provider);
  if (cooling > 0) {
    throw new ProviderError("rate_limited", `${provider} is on cooldown (provider quota exhausted)`, undefined, undefined, cooling);
  }
  for (;;) {
    const window = await tryReserve(provider, est);
    if (window) {
      return {
        settle: async (actual) => {
          if (actual === undefined || actual === est) return;
          await db
            .execute(sql`update llm_usage set tokens = greatest(0, tokens + ${actual - est})
                         where provider = ${provider} and window_start = ${window}`)
            .catch((err) => console.error("[pace] settle failed", err));
        },
        providerRejected: async (retryAfterMs) => {
          if (retryAfterMs !== undefined && retryAfterMs > config.llm.cooldownThresholdMs) {
            await startCooldown(provider, retryAfterMs).catch((e) => console.error("[pace] cooldown failed", e));
          }
        },
      };
    }
    const state = await budgetState(provider);
    const wait = state.resetInMs + 250 + Math.floor(Math.random() * 500);
    if (Date.now() + wait > deadline) {
      throw new ProviderError("rate_limited", `local pace limit: ${provider} ${state.reason ?? "budget"} used`, undefined, undefined, state.resetInMs);
    }
    await sleep(wait);
  }
};
