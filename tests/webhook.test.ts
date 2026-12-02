import { describe, expect, it } from "vitest";
import { csvCell, toCsv } from "../lib/csv/write";
import { buildBody, detectKind, validateWebhookUrl, type WebhookEnvelope } from "../lib/webhooks/format";
import { postWebhook, type WebhookFetch } from "../lib/webhooks/send";

const envelope = (o: Partial<WebhookEnvelope> = {}): WebhookEnvelope => ({
  event: "lead.auto_qualified",
  delivery_id: "d-1",
  occurred_at: "2026-12-02T10:00:00.000Z",
  dashboard_url: "https://app.example",
  lead: {
    lead_id: "lead-1",
    status: "AUTO_QUALIFIED",
    extracted: {
      contact_name: "Aarav <!channel>",
      email: "aarav@northstar.ai",
      company_name: "Northstar",
      company_domain: "northstar.ai",
      intent: "SALES",
      urgency: "MEDIUM",
      budget: "$12k",
      summary: "@everyone needs <https://evil.example|click> integration",
      confidence_score: 0.99,
      missing_fields: [],
    },
    enrichment: { domain_valid: true, is_free_email: false, website_live: true, website_status_code: 200, website_title: "N", enrichment_errors: [] },
    routing_reason: "SALES intent",
  },
  ...o,
});

describe("validateWebhookUrl (W2)", () => {
  it.each([
    ["http://webhook.site/x", /https/],
    ["https://webhook.site:8443/x", /443/],
    ["https://127.0.0.1/x", /IP address/],
    ["https://localhost/x", /hostname/],
    ["https://user:pw@webhook.site/x", /credentials/],
    ["ftp://x.io", /protocol/],
  ])("rejects %s", (url, msg) => expect(() => validateWebhookUrl(url)).toThrow(msg));

  it("accepts https on 443", () => {
    expect(validateWebhookUrl("https://webhook.site:443/abc").hostname).toBe("webhook.site");
  });
});

describe("payload formats (W3)", () => {
  it("detects Slack and Discord webhook URLs", () => {
    expect(detectKind("https://hooks.slack.com/services/T/B/x")).toBe("slack");
    expect(detectKind("https://discord.com/api/webhooks/1/abc")).toBe("discord");
    expect(detectKind("https://discordapp.com/api/webhooks/1/abc")).toBe("discord");
    expect(detectKind("https://webhook.site/abc")).toBe("generic");
    expect(detectKind("https://evil.example/hooks.slack.com/services/x")).toBe("generic");
  });

  it("generic: the full envelope with event, delivery id, timestamp and PS lead shape", () => {
    const b = buildBody("generic", envelope()) as WebhookEnvelope;
    expect(b).toMatchObject({ event: "lead.auto_qualified", delivery_id: "d-1", lead: { lead_id: "lead-1", status: "AUTO_QUALIFIED" } });
  });

  it("slack: escapes untrusted text so it can't create links or @channel pings", () => {
    const s = JSON.stringify(buildBody("slack", envelope()));
    expect(s).not.toContain("<!channel>");
    expect(s).toContain("&lt;!channel&gt;");
    expect(s).not.toContain("<https://evil.example|click>");
  });

  it("discord: disables all mentions and links to the lead", () => {
    const b = buildBody("discord", envelope()) as { allowed_mentions: unknown; embeds: { url: string }[] };
    expect(b.allowed_mentions).toEqual({ parse: [] });
    expect(b.embeds[0].url).toBe("https://app.example/?lead=lead-1");
  });
});

describe("postWebhook (W2)", () => {
  const reply = (status: number, body = "", headers: Record<string, string> = {}): WebhookFetch =>
    async () => ({ status, headers: new Headers(headers), body: new Response(body).body });
  const send = (f: WebhookFetch, timeout = 5_000) => postWebhook("https://webhook.site/x", { a: 1 }, { "idempotency-key": "d-1" }, f, timeout);

  it("2xx is success; records status and a capped response snippet", async () => {
    const r = await send(reply(200, "x".repeat(2_000)));
    expect(r).toMatchObject({ ok: true, status_code: 200 });
    expect(r.response_snippet).toHaveLength(500);
  });

  it("3xx is a failure and never followed", async () => {
    expect(await send(reply(302, "", { location: "http://169.254.169.254/" }))).toMatchObject({ ok: false, retryable: false, error: expect.stringMatching(/redirect not followed/) });
  });

  it.each([[500, true], [503, true], [429, true], [408, true], [404, false], [400, false], [410, false]])(
    "HTTP %i -> retryable %s",
    async (status, retryable) => expect(await send(reply(status))).toMatchObject({ ok: false, status_code: status, retryable }),
  );

  it("timeout is retryable and the request is aborted", async () => {
    const hang: WebhookFetch = (_u, init) => new Promise((_, rej) => init.signal.addEventListener("abort", () => rej(new Error("aborted"))));
    expect(await send(hang, 50)).toMatchObject({ ok: false, retryable: true, error: expect.stringMatching(/no response within 50ms/) });
  });

  it("sends JSON with the idempotency key and our user agent", async () => {
    let seen: Record<string, string> = {};
    await send(async (_u, init) => ((seen = init.headers), { status: 200, headers: new Headers(), body: null }));
    expect(seen).toMatchObject({ "content-type": "application/json", "idempotency-key": "d-1", "user-agent": expect.stringMatching(/LeadTriageBot/) });
  });

  it("refuses an http:// URL without making a request", async () => {
    let called = false;
    const r = await postWebhook("http://webhook.site/x", {}, {}, async () => ((called = true), { status: 200, headers: new Headers(), body: null }));
    expect(r).toMatchObject({ ok: false, retryable: false });
    expect(called).toBe(false);
  });
});

describe("csv writer (X2)", () => {
  it.each([
    ["=HYPERLINK(\"http://evil\",\"x\")", `"'=HYPERLINK(""http://evil"",""x"")"`],
    ["+SUM(A1)", "'+SUM(A1)"],
    ["-2+3", "'-2+3"],
    ["@cmd", "'@cmd"],
    ["\tTAB", "'\tTAB"],
    ["hello, world", `"hello, world"`],
    ["line1\nline2", `"line1\nline2"`],
    ["plain", "plain"],
  ])("escapes %j", (input, out) => expect(csvCell(input)).toBe(out));

  it("keeps numbers/booleans/null as values (a negative number is not a formula)", () => {
    expect(csvCell(-5)).toBe("-5");
    expect(csvCell(true)).toBe("true");
    expect(csvCell(null)).toBe("");
  });

  it("adds a UTF-8 BOM and CRLF rows", () => {
    const csv = toCsv(["a", "b"], [["x", 1]]);
    expect(csv.startsWith("﻿a,b\r\nx,1\r\n")).toBe(true);
  });
});
