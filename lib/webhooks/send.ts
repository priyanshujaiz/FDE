import { fetch as undiciFetch } from "undici";
import { SsrfError, ssrfAgent } from "../enrich/ssrf";
import { parseRetryAfter } from "../pipeline/providers";
import { validateWebhookUrl, WebhookUrlError } from "./format";

export type SendResult = {
  ok: boolean;
  status_code: number | null;
  duration_ms: number;
  error?: string;
  response_snippet?: string;
  /** Worth retrying automatically (timeout, network, 408/429/5xx). */
  retryable: boolean;
  retry_after_ms?: number;
};

type Res = { status: number; headers: { get(n: string): string | null }; body: ReadableStream<Uint8Array> | null };
export type WebhookFetch = (url: string, init: { method: "POST"; headers: Record<string, string>; body: string; redirect: "manual"; signal: AbortSignal }) => Promise<Res>;

const safeFetch: WebhookFetch = (url, init) => undiciFetch(url, { ...init, dispatcher: ssrfAgent }) as unknown as Promise<Res>;

/** First ~500 chars of the response, read with a hard byte cap. */
async function snippet(body: Res["body"]): Promise<string | undefined> {
  if (!body) return undefined;
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  try {
    while (text.length < 500) {
      const { done, value } = await reader.read();
      if (done) break;
      text += decoder.decode(value.subarray(0, 2048), { stream: true });
    }
  } catch {
    /* body stream errors don't change the outcome */
  } finally {
    await reader.cancel().catch(() => {});
  }
  return text.slice(0, 500) || undefined;
}

/**
 * One delivery attempt (W2): https/443 only, SSRF-pinned connection, redirects
 * NOT followed (a 3xx is a failure), success = 2xx within the timeout.
 */
export async function postWebhook(
  url: string,
  body: unknown,
  headers: Record<string, string>,
  fetchFn: WebhookFetch = safeFetch,
  timeoutMs = 5_000,
): Promise<SendResult> {
  const t0 = Date.now();
  const done = (r: Omit<SendResult, "duration_ms">): SendResult => ({ ...r, duration_ms: Date.now() - t0 });
  try {
    validateWebhookUrl(url);
  } catch (e) {
    return done({ ok: false, status_code: null, error: (e as Error).message, retryable: false });
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchFn(url, {
      method: "POST",
      headers: { "content-type": "application/json", "user-agent": "LeadTriageBot/1.0 (+webhook)", ...headers },
      body: JSON.stringify(body),
      redirect: "manual",
      signal: controller.signal,
    });
    const text = await snippet(res.body);
    const s = res.status;
    if (s >= 200 && s < 300) return done({ ok: true, status_code: s, response_snippet: text, retryable: false });
    if (s >= 300 && s < 400) {
      return done({ ok: false, status_code: s, response_snippet: text, retryable: false, error: `redirect not followed (HTTP ${s})` });
    }
    return done({
      ok: false,
      status_code: s,
      response_snippet: text,
      error: `HTTP ${s}`,
      retryable: s === 408 || s === 429 || s >= 500,
      retry_after_ms: parseRetryAfter(res.headers.get("retry-after")),
    });
  } catch (err) {
    if (controller.signal.aborted) return done({ ok: false, status_code: null, error: `no response within ${timeoutMs}ms`, retryable: true });
    const cause = (err as { cause?: unknown })?.cause ?? err;
    if (cause instanceof SsrfError || err instanceof WebhookUrlError || (cause as { code?: string })?.code === "ESSRF_BLOCKED") {
      return done({ ok: false, status_code: null, error: `blocked: ${(cause as Error).message}`, retryable: false });
    }
    const code = (cause as NodeJS.ErrnoException)?.code;
    const permanent = code === "ENOTFOUND" || /certificate|TLS|SSL/i.test(String((cause as Error)?.message));
    return done({ ok: false, status_code: null, error: `${code ?? "network"}: ${(cause as Error)?.message ?? String(err)}`, retryable: !permanent });
  } finally {
    clearTimeout(timer);
  }
}
