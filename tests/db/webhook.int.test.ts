// Delivery engine against the real DB with a fake sender (nothing is POSTed).
// Run with: npm run test:db
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { SendResult } from "../../lib/webhooks/send";

const RUN = !!process.env.DATABASE_URL;

describe.skipIf(!RUN)("webhook deliveries", { timeout: 60_000 }, async () => {
  const { db } = await import("../../lib/db/client");
  const { leads, settings, settingsAudit, webhookDeliveries } = await import("../../lib/db/schema");
  const W = await import("../../lib/webhooks/deliveries");
  const S = await import("../../lib/webhooks/settings");
  const { exportLeads } = await import("../../lib/leads/export");
  const { eq, inArray, sql } = await import("drizzle-orm");

  const created: string[] = [];
  let saved: unknown = null;
  const URL1 = "https://webhook.example.com/one";
  const URL2 = "https://webhook.example.com/two";

  beforeAll(async () => {
    // Remember the real settings and restore them afterwards.
    const [row] = await db.select().from(settings).where(eq(settings.key, "webhook"));
    saved = row?.value ?? null;
  });
  afterAll(async () => {
    if (created.length) await db.delete(leads).where(inArray(leads.id, created));
    if (saved) await db.update(settings).set({ value: saved }).where(eq(settings.key, "webhook"));
    else await db.delete(settings).where(eq(settings.key, "webhook"));
    await db.delete(settingsAudit).where(sql`${settingsAudit.ipHash} = ${"itest"} or ${settingsAudit.newValue}->>'url' like 'https://webhook.example.com/%'`);
  });

  async function seedLead(status: "AUTO_QUALIFIED" | "APPROVED" = "AUTO_QUALIFIED", rawText?: string) {
    const id = crypto.randomUUID();
    created.push(id);
    await db.insert(leads).values({
      id, source: "email", channel: "api", rawText: rawText ?? `webhook test ${id}`, contentHash: `wh-${id}`, status, stage: "completed",
      extracted: { contact_name: "Aarav", email: "a@northstar.ai", company_name: "Northstar", company_domain: "northstar.ai", intent: "SALES", urgency: "MEDIUM", budget: null, summary: "x", confidence_score: 0.9, missing_fields: ["budget"] },
      routingReason: "SALES intent",
    });
    return id;
  }
  const setUrl = (url: string | null) =>
    db.insert(settings).values({ key: "webhook", value: { url, events: ["lead.auto_qualified", "lead.approved"] } })
      .onConflictDoUpdate({ target: settings.key, set: { value: { url, events: ["lead.auto_qualified", "lead.approved"] } } });
  const ok = (): SendResult => ({ ok: true, status_code: 200, duration_ms: 5, retryable: false });
  const err500 = (): SendResult => ({ ok: false, status_code: 500, duration_ms: 5, retryable: true, error: "HTTP 500" });
  const sender = (results: SendResult[], urls: string[] = []) => ({
    send: async (url: string) => (urls.push(url), results.shift() ?? ok()),
    sleep: async () => {},
  });
  const deliveryOf = async (leadId: string) => (await db.select().from(webhookDeliveries).where(eq(webhookDeliveries.leadId, leadId)))[0];

  it("no URL configured -> a `skipped` delivery with a reason (webhooks off by default)", async () => {
    await setUrl(null);
    const id = await seedLead();
    const d = await W.enqueueDelivery(id, "lead.auto_qualified");
    expect(d).toMatchObject({ status: "skipped", lastError: "no webhook configured" });
  });

  it("at most one delivery per lead+event, even under concurrent enqueues (DB unique index)", async () => {
    await setUrl(URL1);
    const id = await seedLead();
    const r = await Promise.all(Array.from({ length: 5 }, () => W.enqueueDelivery(id, "lead.auto_qualified")));
    expect(r.filter(Boolean)).toHaveLength(1);
    const rows = await db.select().from(webhookDeliveries).where(eq(webhookDeliveries.leadId, id));
    expect(rows).toHaveLength(1);
  });

  it("transient failures retry twice more, then `failed`; every attempt is logged", async () => {
    await setUrl(URL1);
    const id = await seedLead();
    const d = (await W.enqueueDelivery(id, "lead.auto_qualified"))!;
    const out = await W.dispatch(d.id, {}, sender([err500(), err500(), err500()]));
    expect(out).toMatchObject({ status: "failed", attempts: 3, lastStatusCode: 500 });
    expect((out!.attemptLog as unknown[]).length).toBe(3);
  });

  it("success after one failure; a succeeded delivery can never be re-sent", async () => {
    await setUrl(URL1);
    const id = await seedLead();
    const d = (await W.enqueueDelivery(id, "lead.auto_qualified"))!;
    expect(await W.dispatch(d.id, {}, sender([err500(), ok()]))).toMatchObject({ status: "succeeded", attempts: 2 });
    await expect(W.retryWebhook(id, sender([]))).rejects.toMatchObject({ status: 409 });
    expect(await W.dispatch(d.id, {}, sender([]))).toMatchObject({ status: "succeeded", attempts: 2 }); // untouched
  });

  it("non-retryable failure (404) stops immediately", async () => {
    await setUrl(URL1);
    const id = await seedLead();
    const d = (await W.enqueueDelivery(id, "lead.auto_qualified"))!;
    const out = await W.dispatch(d.id, {}, sender([{ ok: false, status_code: 404, duration_ms: 1, retryable: false, error: "HTTP 404" }]));
    expect(out).toMatchObject({ status: "failed", attempts: 1 });
  });

  it("manual retry uses the CURRENT url and records it (W4); skipped deliveries become retryable once configured (W5)", async () => {
    await setUrl(null);
    const id = await seedLead();
    await W.enqueueDelivery(id, "lead.auto_qualified"); // skipped
    await setUrl(URL2);
    const urls: string[] = [];
    await W.retryWebhook(id, sender([ok()], urls));
    expect(urls).toEqual([URL2]);
    const d = await deliveryOf(id);
    expect(d.status).toBe("succeeded");
    expect((d.attemptLog as { url: string }[])[0].url).toBe(URL2);
  });

  it("a pending delivery idle for 2+ minutes is `stalled` and retryable; a fresh one is not", async () => {
    await setUrl(URL1);
    const id = await seedLead();
    await W.enqueueDelivery(id, "lead.auto_qualified");
    await expect(W.retryWebhook(id, sender([]))).rejects.toMatchObject({ status: 409 }); // in progress
    await db.update(webhookDeliveries).set({ createdAt: sql`now() - interval '5 minutes'` }).where(eq(webhookDeliveries.leadId, id));
    expect((await W.deliveriesForLead(id))[0]).toMatchObject({ status: "stalled", retryable: true });
    await W.retryWebhook(id, sender([ok()]));
    expect((await deliveryOf(id)).status).toBe("succeeded");
  });

  it("two concurrent dispatches of one delivery send it once (lease)", async () => {
    await setUrl(URL1);
    const id = await seedLead();
    const d = (await W.enqueueDelivery(id, "lead.auto_qualified"))!;
    let sends = 0;
    const slow = { send: async () => (sends++, await new Promise((r) => setTimeout(r, 200)), ok()), sleep: async () => {} };
    await Promise.all([W.dispatch(d.id, {}, slow), W.dispatch(d.id, {}, slow)]);
    expect(sends).toBe(1);
  });

  it("settings: invalid URLs rejected; every change is audited", async () => {
    expect(() => S.parseSettingsBody({ url: "http://webhook.example.com/x" })).toThrow(/https/);
    expect(() => S.parseSettingsBody({ url: "https://10.0.0.1/x" })).toThrow(/IP address/);
    expect(() => S.parseSettingsBody({ url: URL1, events: ["lead.hacked"] })).toThrow(/events/);
    const saved1 = await S.saveWebhookSettings(S.parseSettingsBody({ url: URL1 }), "itest");
    expect(saved1).toMatchObject({ url: URL1, kind: "generic" });
    const changes = await S.recentChanges(1);
    expect(changes[0]).toMatchObject({ to: URL1 });
    expect(changes[0].ip_hash).toHaveLength(16);
  });

  it("export: the dashboard's filter, reviewer edits win, raw text last, formula text untouched until CSV writing", async () => {
    const tag = crypto.randomUUID();
    const id = await seedLead("APPROVED", `=cmd|' /C calc'!A0 ${tag}`);
    await db.update(leads).set({ extractedEdited: { contact_name: "Edited Name", email: "a@northstar.ai", company_name: "Northstar", company_domain: "northstar.ai", intent: "SALES", urgency: "HIGH", budget: "$5k", summary: "y", confidence_score: 0.9, missing_fields: [] } }).where(eq(leads.id, id));
    const rows = await exportLeads({ filter: "APPROVED", q: tag });
    expect(rows).toHaveLength(1);
    expect(rows[0][0]).toBe(id);
    expect(rows[0][6]).toBe("Edited Name");
    expect(rows[0][16]).toBe(true); // edited flag
    expect(String(rows[0][rows[0].length - 1])).toMatch(/^=cmd/);
  });
});
