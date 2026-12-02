import { Agent, fetch as undiciFetch } from "undici";
import { config } from "../config";
import { cacheKey, TtlCache } from "./cache";
import { guardedLookup, SsrfError, validateUrl } from "./ssrf";

export type WebsiteOutcome =
  | "ok" // got a final response (live or not, see `live`)
  | "timeout"
  | "blocked" // SSRF guard refused the destination
  | "dns_error"
  | "connect_error"
  | "tls_error"
  | "too_many_redirects"
  | "redirected_off_domain" // final response served by an unrelated host
  | "parked" // title says the domain is parked / for sale
  | "error";

export type WebsiteResult = {
  domain: string;
  live: boolean;
  status_code: number | null;
  title: string | null;
  final_url: string | null;
  outcome: WebsiteOutcome;
  error?: string;
  hops: { url: string; status?: number; error?: string }[];
  duration_ms: number;
  /** True when this result was reused from the per-instance cache. */
  cached?: boolean;
};

type FetchInit = { signal: AbortSignal; headers: Record<string, string>; redirect: "manual" };
type MinimalResponse = {
  status: number;
  headers: { get(name: string): string | null };
  body: ReadableStream<Uint8Array> | null;
};
export type FetchFn = (url: string, init: FetchInit) => Promise<MinimalResponse>;

// All connections go through guardedLookup: the IP validated is the IP dialled.
const agent = new Agent({ connect: { lookup: guardedLookup } });
const safeFetch: FetchFn = (url, init) =>
  undiciFetch(url, { ...init, dispatcher: agent }) as unknown as Promise<MinimalResponse>;

const REDIRECTS = new Set([301, 302, 303, 307, 308]);
const LIVE_EXTRA = new Set([401, 403, 429]); // real server, blocking bots (E2)

export const isLiveStatus = (s: number) => (s >= 200 && s < 300) || LIVE_EXTRA.has(s);

/**
 * The final response must come from the company's own domain or its www twin.
 * acme.io <-> www.acme.io is fine; acme.io -> hugedomains.com is not, and
 * neither is a different subdomain (shop.acme.io). A company that moved to a
 * new domain therefore lands in NEEDS_REVIEW, never REJECTED.
 */
export function isSameSite(finalHost: string, domain: string): boolean {
  const bare = (h: string) => h.toLowerCase().replace(/\.$/, "").replace(/^www\./, "");
  return bare(finalHost) === bare(domain);
}

// Clear parking / for-sale signals only; a generic or empty title is not one.
const PARKED_TITLE =
  /\b(domain (name )?(is )?for sale|this domain (is|may be) for sale|buy this domain|domain parking|parked (domain|free)|is parked|hugedomains|sedo|dan\.com|afternic|bodis|parkingcrew|domain expired)\b/i;

export const isParkedTitle = (title: string) => PARKED_TITLE.test(title);

class HopError extends Error {
  constructor(public outcome: WebsiteOutcome, message: string) {
    super(message);
  }
}

function classify(err: unknown, signal: AbortSignal): HopError {
  if (err instanceof HopError) return err;
  if (signal.aborted) return new HopError("timeout", `no response within ${config.enrich.httpDeadlineMs}ms`);
  if (err instanceof SsrfError) return new HopError("blocked", err.message);
  // undici wraps socket errors: TypeError("fetch failed", { cause })
  const cause = (err as { cause?: unknown })?.cause ?? err;
  if (cause instanceof SsrfError) return new HopError("blocked", cause.message);
  const code = String((cause as NodeJS.ErrnoException)?.code ?? "");
  const msg = (cause as Error)?.message ?? String(cause);
  if (code === "ESSRF_BLOCKED") return new HopError("blocked", msg);
  if (code === "ENOTFOUND" || code === "ENODATA") return new HopError("dns_error", `${code}: host not found`);
  if (/^(ERR_TLS|ERR_SSL|CERT_|DEPTH_ZERO|SELF_SIGNED|UNABLE_TO_VERIFY|HOSTNAME_MISMATCH)/.test(code) || /certificate|TLS|SSL/i.test(msg)) {
    return new HopError("tls_error", `${code || "TLS"}: ${msg}`);
  }
  if (/^(ECONNREFUSED|ECONNRESET|EHOSTUNREACH|ENETUNREACH|EPIPE|UND_ERR_SOCKET|UND_ERR_CONNECT_TIMEOUT)$/.test(code)) {
    return new HopError("connect_error", `${code}: ${msg}`);
  }
  return new HopError("error", code ? `${code}: ${msg}` : msg);
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };

export function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
    if (e[0] === "#") {
      const n = e[1].toLowerCase() === "x" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : m;
    }
    return ENTITIES[e.toLowerCase()] ?? m;
  });
}

export function extractTitle(html: string): string | null {
  const m = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  if (!m) return null;
  const t = decodeEntities(m[1]).replace(/\s+/g, " ").trim().slice(0, 200);
  return t || null;
}

/** Stream at most maxBytes; stop early once </title> has been seen. */
async function readHead(body: ReadableStream<Uint8Array>, maxBytes: number): Promise<string> {
  const reader = body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: false });
  let text = "";
  let bytes = 0;
  try {
    while (bytes < maxBytes) {
      const { done, value } = await reader.read();
      if (done) break;
      const chunk = value.subarray(0, maxBytes - bytes);
      bytes += chunk.byteLength;
      text += decoder.decode(chunk, { stream: true });
      if (/<\/title>/i.test(text)) break;
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  return text;
}

async function discard(res: MinimalResponse) {
  await res.body?.cancel().catch(() => {});
}

export async function checkWebsite(domain: string, fetchFn: FetchFn = safeFetch): Promise<WebsiteResult> {
  const t0 = Date.now();
  const { httpDeadlineMs, maxRedirects, maxBodyBytes, userAgent } = config.enrich;
  const controller = new AbortController();
  // One deadline for everything (all hops, the http fallback, the body read).
  // Aborting cancels the in-flight socket, not just our await.
  const timer = setTimeout(() => controller.abort(), httpDeadlineMs);
  const hops: WebsiteResult["hops"] = [];
  const init: FetchInit = {
    signal: controller.signal,
    redirect: "manual",
    headers: { "user-agent": userAgent, accept: "text/html,application/xhtml+xml;q=0.9,*/*;q=0.5" },
  };

  async function follow(start: string): Promise<{ res: MinimalResponse; url: string }> {
    let current = start;
    for (let i = 0; ; i++) {
      let url: URL;
      try {
        url = validateUrl(current); // re-checked on every hop
      } catch (err) {
        hops.push({ url: current, error: (err as Error).message });
        throw classify(err, controller.signal);
      }
      let res: MinimalResponse;
      try {
        res = await fetchFn(url.href, init);
      } catch (err) {
        const e = classify(err, controller.signal);
        hops.push({ url: url.href, error: e.message });
        throw e;
      }
      hops.push({ url: url.href, status: res.status });
      const location = res.headers.get("location");
      if (!REDIRECTS.has(res.status) || !location) return { res, url: url.href };
      await discard(res);
      if (i >= maxRedirects) throw new HopError("too_many_redirects", `more than ${maxRedirects} redirects`);
      current = new URL(location, url).href;
    }
  }

  const result = (r: Omit<WebsiteResult, "domain" | "hops" | "duration_ms">): WebsiteResult => ({
    domain,
    hops,
    duration_ms: Date.now() - t0,
    ...r,
  });
  const failed = (e: HopError) =>
    result({ live: false, status_code: null, title: null, final_url: null, outcome: e.outcome, error: e.message });

  try {
    let final: { res: MinimalResponse; url: string };
    try {
      final = await follow(`https://${domain}/`);
    } catch (err) {
      const e = classify(err, controller.signal);
      // E4: plain-http fallback only for connect/TLS failures, never after a timeout.
      if (e.outcome !== "connect_error" && e.outcome !== "tls_error") return failed(e);
      try {
        final = await follow(`http://${domain}/`);
      } catch (err2) {
        const e2 = classify(err2, controller.signal);
        return failed(new HopError(e2.outcome, `https: ${e.message}; http: ${e2.message}`));
      }
    }

    const { res, url } = final;
    const type = res.headers.get("content-type") ?? "";
    let title: string | null = null;
    if (/text\/html|application\/xhtml/i.test(type) && res.body) {
      try {
        title = extractTitle(await readHead(res.body, maxBodyBytes));
      } catch {
        // Body read failed/timed out after headers: status is still valid.
      }
    } else {
      await discard(res);
    }
    // Status, title and final URL are always kept for the audit trace, even
    // when the evidence below makes the site "not live".
    const seen = { status_code: res.status, title, final_url: url };
    const finalHost = new URL(url).hostname;
    if (!isSameSite(finalHost, domain)) {
      return result({
        ...seen,
        live: false,
        outcome: "redirected_off_domain",
        error: `HTTP ${res.status} from ${finalHost} (${url})`,
      });
    }
    if (title && isParkedTitle(title)) {
      return result({
        ...seen,
        live: false,
        outcome: "parked",
        error: `domain parked or for sale: HTTP ${res.status}, title "${title}"`,
      });
    }
    const live = isLiveStatus(res.status);
    return result({ ...seen, live, outcome: "ok", ...(live ? {} : { error: `HTTP ${res.status}` }) });
  } catch (err) {
    return failed(classify(err, controller.signal));
  } finally {
    clearTimeout(timer);
  }
}

const siteCache = new TtlCache<WebsiteResult>((r) =>
  r.outcome === "ok" ? config.enrich.cacheOkMs : config.enrich.cacheFailMs,
);

export const checkWebsiteCached = async (domain: string): Promise<WebsiteResult> => {
  const d = cacheKey(domain);
  const { value, hit } = await siteCache.lookup(`web:${d}`, () => checkWebsite(d));
  return hit ? { ...value, cached: true } : value;
};
