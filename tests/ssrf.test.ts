import type { LookupAddress } from "node:dns";
import { describe, expect, it } from "vitest";
import { isBlockedIp, makeGuardedLookup, validateUrl } from "../lib/enrich/ssrf";

describe("isBlockedIp", () => {
  it.each([
    "127.0.0.1", "10.1.2.3", "172.16.0.1", "172.31.255.255", "192.168.1.1",
    "169.254.169.254", // cloud metadata
    "100.64.0.1", "0.0.0.0", "224.0.0.1", "255.255.255.255", "198.18.0.1",
    "::1", "::", "fd00::1", "fe80::1", "::ffff:127.0.0.1", "::ffff:10.0.0.1",
    "64:ff9b::7f00:1", "2002:7f00:1::", "ff02::1", "2001:db8::1",
  ])("blocks %s", (ip) => expect(isBlockedIp(ip)).toBe(true));

  it.each(["8.8.8.8", "1.1.1.1", "172.32.0.1", "100.128.0.1", "2606:4700:4700::1111"])(
    "allows %s",
    (ip) => expect(isBlockedIp(ip)).toBe(false),
  );
});

describe("validateUrl", () => {
  it.each([
    ["ftp://acme.io/", /protocol/],
    ["file:///etc/passwd", /protocol/],
    ["http://127.0.0.1/", /IP address/],
    ["http://[::1]/", /IP address/],
    ["http://2130706433/", /IP address|hostname/], // decimal IP; WHATWG URL turns it into 127.0.0.1
    ["https://acme.io:8080/", /port/],
    ["https://user:pw@acme.io/", /credentials/],
    ["http://localhost/", /hostname/],
    ["not a url", /invalid URL/],
  ])("rejects %s", (url, reason) => {
    expect(() => validateUrl(url)).toThrow(reason);
  });

  it.each(["https://acme.io/", "http://www.acme.io:80/x", "https://acme.io:443/"])("accepts %s", (url) => {
    expect(validateUrl(url).hostname).toMatch(/acme\.io$/);
  });
});

describe("guardedLookup (runs inside the socket connect)", () => {
  const fakeResolve = (addrs: LookupAddress[]) =>
    ((_h: string, _o: unknown, cb: (e: null, a: LookupAddress[]) => void) => cb(null, addrs)) as never;

  const run = (addrs: LookupAddress[], all = true) =>
    new Promise<{ err: Error | null; res: unknown }>((resolve) =>
      makeGuardedLookup(fakeResolve(addrs))("evil.example.com", { all }, (err, res) =>
        resolve({ err, res }),
      ),
    );

  it("rejects when ANY returned address is restricted (mixed answer)", async () => {
    const { err } = await run([
      { address: "93.184.216.34", family: 4 },
      { address: "127.0.0.1", family: 4 },
    ]);
    expect(err?.message).toMatch(/restricted address 127\.0\.0\.1/);
  });

  it("rejects a DNS answer pointing at cloud metadata (rebinding)", async () => {
    const { err } = await run([{ address: "169.254.169.254", family: 4 }]);
    expect((err as NodeJS.ErrnoException).code).toBe("ESSRF_BLOCKED");
  });

  it("passes validated public addresses through, honouring options.all", async () => {
    const addrs = [{ address: "93.184.216.34", family: 4 }];
    expect((await run(addrs, true)).res).toEqual(addrs);
    expect((await run(addrs, false)).res).toBe("93.184.216.34");
  });
});

describe("validateUrl with international domains", () => {
  it("accepts IDN hosts (converted to punycode by URL)", () => {
    expect(validateUrl("https://münchen.de/").hostname).toBe("xn--mnchen-3ya.de");
    expect(validateUrl("https://пример.рф/").hostname).toBe("xn--e1afmkfd.xn--p1ai");
  });
});
