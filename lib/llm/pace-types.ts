// DB-free pace types so the extractor stays unit-testable without a database.
import type { ProviderName } from "../pipeline/providers";

export type PaceTicket = {
  settle: (actualTokens: number | undefined) => Promise<void>;
  /** The provider itself answered 429; a long retry hint puts it on cooldown. */
  providerRejected?: (retryAfterMs: number | undefined) => Promise<void>;
};
export type PaceFn = (provider: ProviderName, estTokens: number, maxWaitMs: number) => Promise<PaceTicket>;

/** Rough token estimate: ~4 chars/token for the prompt + headroom for reasoning and output. */
export const estimateTokens = (chars: number) => Math.ceil(chars / 4) + 600;
