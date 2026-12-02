import { describe, expect, it, vi } from "vitest";
import { TtlCache } from "../lib/enrich/cache";
import { SsrfError } from "../lib/enrich/ssrf";
import { checkWebsite, decodeEntities, extractTitle, type FetchFn } from "../lib/enrich/website";

type Reply = { status: number; location?: string; type?: string; html?: string } | Error | "hang";

function fakeFetch(routes: Record<string, Reply>) {
  const calls: string[] = [];
  const fn: FetchFn = async (url, init) => {
    calls.push(url);
    const r = routes[url];
    if (r === undefined) throw new Error(`unexpected fetch ${url}`);
    if (r === "hang") {
      return new Promise((_, reject) =>
        init.signal.addEventListener("abort", () => reject(new Error("aborted"))),
      );
    }
    if (r instanceof Error) throw r;
    const headers = new Headers();
    if (r.location) headers.set("location", r.location);
    headers.set("content-type", r.type ?? "text/html; charset=utf-8");
    return { status: r.status, headers, body: new Response(r.html ?? "").body };
  };
  return { fn, calls };
}

const fetchFailed = (code: string) => Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error(code), { code }) });

describe("extractTitle / decodeEntities", () => {
  it("decodes entities, collapses whitespace, caps at 200 chars", () => {
    expect(extractTitle("<html><title>\n  Acme &amp; Co &#8212; &#x2713; Home </title>")).toBe("Acme & Co — ✓ Home");
    expect(extractTitle(`<title>${"a".repeat(500)}</title>`)).toHaveLength(200);
    expect(extractTitle("<p>no title</p>")).toBeNull();
    expect(decodeEntities("&bogus; &#0;")).toBe("&bogus; &#0;");
  });
});

describe("checkWebsite", () => {
  it("follows redirects (relative too) and evaluates the FINAL response", async () => {
    const { fn, calls } = fakeFetch({
      "https://acme.io/": { status: 301, location: "https://www.acme.io/" },
      "https://www.acme.io/": { status: 302, location: "/home" },
      "https://www.acme.io/home": { status: 200, html: "<title>Acme</title>" },
    });
    const r = await checkWebsite("acme.io", fn);
    expect(r).toMatchObject({ live: true, status_code: 200, title: "Acme", final_url: "https://www.acme.io/home" });
    expect(calls).toHaveLength(3);
  });

  it("gives up after 3 redirects", async () => {
    const { fn } = fakeFetch({
      "https://loop.io/": { status: 302, location: "/a" },
      "https://loop.io/a": { status: 302, location: "/b" },
      "https://loop.io/b": { status: 302, location: "/c" },
      "https://loop.io/c": { status: 302, location: "/d" },
    });
    const r = await checkWebsite("loop.io", fn);
    expect(r.outcome).toBe("too_many_redirects");
    expect(r.live).toBe(false);
  });

  it("blocks a redirect to an internal address before connecting", async () => {
    const { fn, calls } = fakeFetch({
      "https://evil.io/": { status: 302, location: "http://169.254.169.254/latest/meta-data/" },
    });
    const r = await checkWebsite("evil.io", fn);
    expect(r.outcome).toBe("blocked");
    expect(calls).toEqual(["https://evil.io/"]); // metadata URL never fetched
  });

  it("reports SSRF blocks raised inside the connect (DNS points inward)", async () => {
    const err = Object.assign(new TypeError("fetch failed"), { cause: new SsrfError("rebind.io resolves to restricted address 127.0.0.1") });
    const { fn } = fakeFetch({ "https://rebind.io/": err });
    expect((await checkWebsite("rebind.io", fn)).outcome).toBe("blocked");
  });

  it.each([
    [200, true], [204, true], [401, true], [403, true], [429, true], [404, false], [500, false], [503, false],
  ])("status %i -> live=%s, code always recorded", async (status, live) => {
    const { fn } = fakeFetch({ "https://s.io/": { status } });
    const r = await checkWebsite("s.io", fn);
    expect(r.live).toBe(live);
    expect(r.status_code).toBe(status);
  });

  it("falls back to http on a TLS / connection error", async () => {
    const { fn, calls } = fakeFetch({
      "https://old.io/": fetchFailed("ERR_TLS_CERT_ALTNAME_INVALID"),
      "http://old.io/": { status: 200, html: "<title>Old</title>" },
    });
    const r = await checkWebsite("old.io", fn);
    expect(r).toMatchObject({ live: true, title: "Old", final_url: "http://old.io/" });
    expect(calls).toEqual(["https://old.io/", "http://old.io/"]);
  });

  it("does NOT fall back after a DNS failure", async () => {
    const { fn, calls } = fakeFetch({ "https://dead.io/": fetchFailed("ENOTFOUND") });
    const r = await checkWebsite("dead.io", fn);
    expect(r.outcome).toBe("dns_error");
    expect(calls).toHaveLength(1);
  });

  it("times out at the deadline, cancels, and does NOT fall back", async () => {
    vi.useFakeTimers();
    const { fn, calls } = fakeFetch({ "https://slow.io/": "hang", "http://slow.io/": { status: 200 } });
    const p = checkWebsite("slow.io", fn);
    await vi.advanceTimersByTimeAsync(5_001);
    const r = await p;
    vi.useRealTimers();
    expect(r.outcome).toBe("timeout");
    expect(calls).toEqual(["https://slow.io/"]);
  });

  it("off-domain redirect is not live, but status/title/final_url are kept (FreightPulse case)", async () => {
    const parked = "https://www.hugedomains.com/domain_profile.cfm?d=freightpulse.com";
    const { fn } = fakeFetch({
      "https://freightpulse.com/": { status: 302, location: parked },
      [parked]: { status: 403, html: "<title>Just a moment...</title>" },
    });
    const r = await checkWebsite("freightpulse.com", fn);
    expect(r).toMatchObject({
      live: false,
      outcome: "redirected_off_domain",
      status_code: 403,
      final_url: parked,
      title: "Just a moment...",
    });
    expect(r.error).toMatch(/^HTTP 403 from www\.hugedomains\.com/);
  });

  it("www <-> bare redirects stay on-site; other subdomains do not", async () => {
    const { fn } = fakeFetch({
      "https://acme.io/": { status: 301, location: "https://www.acme.io/" },
      "https://www.acme.io/": { status: 200 },
      "https://www.beta.io/": { status: 301, location: "https://beta.io/" },
      "https://beta.io/": { status: 200 },
      "https://gamma.io/": { status: 301, location: "https://shop.gamma.io/" },
      "https://shop.gamma.io/": { status: 200 },
    });
    expect((await checkWebsite("acme.io", fn)).live).toBe(true);
    expect((await checkWebsite("www.beta.io", fn)).live).toBe(true);
    expect((await checkWebsite("gamma.io", fn)).outcome).toBe("redirected_off_domain");
  });

  it.each([
    "This domain is for sale!",
    "freightpulse.com - Buy this domain",
    "Domain Parking | Sedo",
    "acme.io is parked free, courtesy of GoDaddy.com",
  ])("parked title %j -> not live", async (title) => {
    const { fn } = fakeFetch({ "https://p.io/": { status: 200, html: `<title>${title}</title>` } });
    const r = await checkWebsite("p.io", fn);
    expect(r).toMatchObject({ live: false, outcome: "parked", status_code: 200 });
  });

  it("ordinary titles are not mistaken for parking", async () => {
    const { fn } = fakeFetch({ "https://ok.io/": { status: 200, html: "<title>Sales automation for SMBs</title>" } });
    expect((await checkWebsite("ok.io", fn)).live).toBe(true);
  });

  it("does not parse a title from non-HTML responses", async () => {
    const { fn } = fakeFetch({ "https://api.io/": { status: 200, type: "application/json", html: "<title>x</title>" } });
    expect((await checkWebsite("api.io", fn)).title).toBeNull();
  });
});

describe("TtlCache", () => {
  it("shares one in-flight lookup and expires by TTL", async () => {
    let t = 0;
    const cache = new TtlCache<string>((v) => (v === "ok" ? 100 : 10), 10, () => t);
    const compute = vi.fn(async () => "ok");
    await Promise.all([cache.get("k", compute), cache.get("k", compute), cache.get("k", compute)]);
    expect(compute).toHaveBeenCalledTimes(1);
    t = 99;
    await cache.get("k", compute);
    expect(compute).toHaveBeenCalledTimes(1);
    t = 101;
    await cache.get("k", compute);
    expect(compute).toHaveBeenCalledTimes(2);
  });

  it("reports whether a value was reused (for an honest audit trace)", async () => {
    const cache = new TtlCache<string>(() => 100);
    const compute = async () => "v";
    expect(await cache.lookup("k", compute)).toEqual({ value: "v", hit: false });
    expect(await cache.lookup("k", compute)).toEqual({ value: "v", hit: true });
  });

  it("does not cache a thrown lookup", async () => {
    const cache = new TtlCache<string>(() => 100);
    await expect(cache.get("k", async () => { throw new Error("x"); })).rejects.toThrow("x");
    expect(await cache.get("k", async () => "ok")).toBe("ok");
  });
});
