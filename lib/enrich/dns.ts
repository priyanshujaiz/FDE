import { Resolver } from "node:dns/promises";
import { config } from "../config";
import { cacheKey, TtlCache } from "./cache";

export type MxOutcome = "ok" | "nxdomain" | "no_mx" | "null_mx" | "timeout" | "error";

export type MxResult = {
  domain: string;
  valid: boolean;
  outcome: MxOutcome;
  mx: string[];
  has_a_record?: boolean;
  attempts: number;
  error?: string;
  duration_ms: number;
  /** True when this result was reused from the per-instance cache. */
  cached?: boolean;
};

// Definitive answers are never retried; only these are (E4).
const TRANSIENT = new Set(["ETIMEOUT", "ESERVFAIL", "ECONNREFUSED", "EREFUSED", "ECANCELLED", "EAI_AGAIN"]);

function code(err: unknown): string {
  return (err as NodeJS.ErrnoException)?.code ?? "UNKNOWN";
}

/** One query with a hard timeout that also cancels the in-flight query. */
async function query<T>(fn: (r: Resolver) => Promise<T>): Promise<T> {
  const r = new Resolver({ timeout: config.enrich.dnsTimeoutMs, tries: 1 });
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      fn(r),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          r.cancel();
          reject(Object.assign(new Error("DNS timeout"), { code: "ETIMEOUT" }));
        }, config.enrich.dnsTimeoutMs + 250);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function withRetry<T>(fn: (r: Resolver) => Promise<T>, counter: { n: number }): Promise<T> {
  for (let i = 1; ; i++) {
    counter.n = i;
    try {
      return await query(fn);
    } catch (err) {
      if (i >= config.enrich.dnsAttempts || !TRANSIENT.has(code(err))) throw err;
    }
  }
}

async function hasAddress(domain: string): Promise<boolean> {
  const any = async (fn: (r: Resolver) => Promise<string[]>) =>
    query(fn).then((a) => a.length > 0, () => false);
  const [v4, v6] = await Promise.all([any((r) => r.resolve4(domain)), any((r) => r.resolve6(domain))]);
  return v4 || v6;
}

/** E1: valid only with a real MX record. Never throws. */
export async function lookupMx(domain: string): Promise<MxResult> {
  const t0 = Date.now();
  const counter = { n: 0 };
  const done = (r: Omit<MxResult, "domain" | "attempts" | "duration_ms">): MxResult => ({
    domain,
    attempts: counter.n,
    duration_ms: Date.now() - t0,
    ...r,
  });

  try {
    const records = await withRetry((r) => r.resolveMx(domain), counter);
    const hosts = records.sort((a, b) => a.priority - b.priority).map((m) => m.exchange);
    // RFC 7505 null MX: a single record with an empty / "." exchange.
    if (hosts.length > 0 && hosts.every((h) => h === "" || h === ".")) {
      return done({ valid: false, outcome: "null_mx", mx: [], error: "domain publishes a null MX (accepts no email)" });
    }
    if (hosts.length === 0) {
      return done({ valid: false, outcome: "no_mx", mx: [], error: "no MX records" });
    }
    return done({ valid: true, outcome: "ok", mx: hosts.slice(0, 5) });
  } catch (err) {
    const c = code(err);
    if (c === "ENOTFOUND") {
      return done({ valid: false, outcome: "nxdomain", mx: [], error: "domain does not exist (NXDOMAIN)" });
    }
    if (c === "ENODATA") {
      const a = await hasAddress(domain);
      return done({
        valid: false,
        outcome: "no_mx",
        mx: [],
        has_a_record: a,
        error: a
          ? "no MX records; domain has an A/AAAA record (implicit MX not accepted)"
          : "no MX records",
      });
    }
    if (c === "ETIMEOUT") {
      return done({ valid: false, outcome: "timeout", mx: [], error: `DNS timeout after ${counter.n} attempts` });
    }
    return done({ valid: false, outcome: "error", mx: [], error: `DNS error ${c}` });
  }
}

const mxCache = new TtlCache<MxResult>((r) =>
  r.outcome === "timeout" || r.outcome === "error"
    ? config.enrich.cacheFailMs
    : config.enrich.cacheOkMs,
);

export const lookupMxCached = async (domain: string): Promise<MxResult> => {
  const d = cacheKey(domain);
  const { value, hit } = await mxCache.lookup(`mx:${d}`, () => lookupMx(d));
  return hit ? { ...value, cached: true } : value;
};
