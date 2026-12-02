// Run with: npm run test:db
import { afterAll, describe, expect, it, vi } from "vitest";
import type { EnrichmentResult } from "../../lib/enrich";
import type { ExtractedLead } from "../../lib/pipeline/schema";

const RUN = !!process.env.DATABASE_URL;

const EXTRACTED: ExtractedLead = {
  contact_name: "Neha",
  email: "neha@freightpulse.com",
  company_name: "FreightPulse",
  company_domain: "freightpulse.com",
  intent: "SALES",
  urgency: "HIGH",
  budget: null,
  summary: "Wants to automate WhatsApp orders.",
  confidence_score: 0.95,
  missing_fields: ["budget"],
};
const freshEnrichment = (domain: string): EnrichmentResult => ({
  enrichment: { domain_valid: true, is_free_email: false, website_live: true, website_status_code: 200, website_title: "Acme", enrichment_errors: [] },
  detail: { email_domain: domain, email_dns: "VALID", dns_result: "ok", website_domain: domain, website_outcome: "ok", website_final_url: `https://${domain}/` },
  dns: null,
  website: null,
  duration_ms: 1,
});

describe.skipIf(!RUN)("review workflow", async () => {
  const { db } = await import("../../lib/db/client");
  const { leads, leadEvents } = await import("../../lib/db/schema");
  const { editLead, approveLead, rejectLead, retryLead } = await import("../../lib/leads/review");
  const { getLeadDetail, listLeads } = await import("../../lib/leads/queries");
  const { and, eq, inArray } = await import("drizzle-orm");

  const noop = async () => {}; // never POST webhooks from tests
  const tag = `itest-${crypto.randomUUID()}`;
  const created: string[] = [];
  async function seed(o: Partial<typeof leads.$inferInsert> = {}) {
    const id = crypto.randomUUID();
    created.push(id);
    await db.insert(leads).values({
      id,
      source: "email",
      channel: "ui",
      rawText: `review test ${tag} ${id}`,
      contentHash: `hash-${id}`,
      status: "NEEDS_REVIEW",
      stage: "completed",
      extractionOk: true,
      extracted: EXTRACTED,
      enrichment: { domain_valid: false, is_free_email: false, website_live: false, website_status_code: 403, website_title: null, enrichment_errors: ["dns: no MX"] },
      enrichmentDetail: { email_domain: "freightpulse.com", email_dns: "INVALID", dns_result: "no_mx", website_domain: "freightpulse.com", website_outcome: "redirected_off_domain", website_final_url: null },
      routingReason: "Email domain has no MX records (freightpulse.com)",
      ...o,
    });
    return id;
  }
  const reviewEvents = (id: string) =>
    db.select().from(leadEvents).where(and(eq(leadEvents.leadId, id), eq(leadEvents.stage, "review")));
  const caught = async (p: Promise<unknown>) => {
    try {
      await p;
    } catch (e) {
      return e as { status: number; extra: Record<string, unknown> };
    }
    throw new Error("expected rejection");
  };

  afterAll(async () => {
    if (created.length) await db.delete(leads).where(inArray(leads.id, created));
  });

  it("approve race: two simultaneous approvals -> one wins, the other gets 409 + current status", async () => {
    const id = await seed();
    const [a, b] = await Promise.allSettled([approveLead(id, null, noop), approveLead(id, "me too", noop)]);
    const ok = [a, b].filter((r) => r.status === "fulfilled");
    const bad = [a, b].filter((r) => r.status === "rejected") as PromiseRejectedResult[];
    expect(ok).toHaveLength(1);
    expect(bad[0].reason).toMatchObject({ status: 409, extra: { current_status: "APPROVED" } });
    const [row] = await db.select().from(leads).where(eq(leads.id, id));
    expect(row.status).toBe("APPROVED");
    expect(row.reviewedAt).not.toBeNull();
    const ev = await reviewEvents(id);
    expect(ev).toHaveLength(1);
    expect(ev[0].detail).toMatchObject({ action: "approve", reviewer: "anonymous", before: "NEEDS_REVIEW", after: "APPROVED" });
  });

  it("reject works from FAILED and stores the reason; final states refuse further actions", async () => {
    const id = await seed({ status: "FAILED", stage: "failed", failedStage: "enrichment" });
    expect(await rejectLead(id, "junk")).toMatchObject({ status: "REJECTED", before: "FAILED" });
    const [row] = await db.select().from(leads).where(eq(leads.id, id));
    expect(row.reviewNote).toBe("junk");
    expect((await caught(approveLead(id, null, noop))).status).toBe(409);
    expect((await caught(editLead(id, { budget: "$1k" }))).status).toBe(409);
  });

  it("cannot approve an AUTO_QUALIFIED lead", async () => {
    const id = await seed({ status: "AUTO_QUALIFIED" });
    expect(await caught(approveLead(id, null, noop))).toMatchObject({ status: 409, extra: { current_status: "AUTO_QUALIFIED" } });
  });

  it("edit: stored separately, re-enriches on email change, recommendation only, status unchanged", async () => {
    const id = await seed();
    const enrich = vi.fn(async () => freshEnrichment("freightpulse.io"));
    const r = await editLead(id, { email: "Neha@FreightPulse.io", company_domain: "https://www.freightpulse.io/", budget: "$5k" }, { enrich });
    expect(r).toMatchObject({ re_enriched: true, recommendation: { status: "AUTO_QUALIFIED" } });
    expect(enrich).toHaveBeenCalledTimes(1);

    const d = (await getLeadDetail(id))!;
    expect(d.status).toBe("NEEDS_REVIEW"); // advice only
    expect(d.extracted_original).toMatchObject({ email: "neha@freightpulse.com" }); // LLM output intact
    expect(d.extracted).toMatchObject({ email: "neha@freightpulse.io", company_domain: "freightpulse.io", budget: "$5k", confidence_score: 0.95 });
    expect(d.extracted?.missing_fields).toEqual([]); // recomputed
    expect(d.edited_fields.sort()).toEqual(["budget", "company_domain", "email"]);
    expect(d.enrichment).toMatchObject({ domain_valid: true });
    expect(d.actions).toMatchObject({ approve: true, edit: true });

    const ev = await reviewEvents(id);
    expect(ev[0].detail).toMatchObject({ action: "edit", re_enriched: true, previous_enrichment: { domain_valid: false } });
    const reEnrichEvents = d.events.filter((e) => e.stage === "enrichment_dns" && (e.detail as { trigger?: string })?.trigger === "review_edit");
    expect(reEnrichEvents).toHaveLength(1);
  });

  it("edit without contact changes does not re-enrich", async () => {
    const id = await seed();
    const enrich = vi.fn();
    expect(await editLead(id, { urgency: "LOW", summary: "Changed" }, { enrich })).toMatchObject({ re_enriched: false });
    expect(enrich).not.toHaveBeenCalled();
  });

  it.each([
    [{ email: "not-an-email" }, "email"],
    [{ company_domain: "localhost" }, "company_domain"],
    [{ intent: "HOT" }, "intent"],
    [{ summary: "  " }, "summary"],
    [{ confidence_score: 1 }, undefined], // not editable
    [{}, undefined],
  ])("rejects invalid edit %j", async (body, field) => {
    const id = await seed();
    const e = await caught(editLead(id, body, { enrich: vi.fn() }));
    expect(e.status).toBe(400);
    if (field) expect(e.extra.field).toBe(field);
  });

  it("retry is refused when not allowed (completed NEEDS_REVIEW with a good extraction)", async () => {
    const id = await seed();
    expect((await caught(retryLead(id))).status).toBe(409);
  });

  it("404 for unknown leads", async () => {
    expect((await caught(approveLead(crypto.randomUUID(), null, noop))).status).toBe(404);
  });

  it("list: search is case-insensitive and LIKE wildcards are literal", async () => {
    const id = await seed({ rawText: `Percent 100%_off deal ${tag}` });
    const hit = await listLeads({ filter: "all", q: `100%_OFF DEAL ${tag}`, page: 1 });
    expect(hit.rows.map((r) => r.id)).toEqual([id]);
    const miss = await listLeads({ filter: "all", q: `100xyoff deal ${tag}`, page: 1 });
    expect(miss.rows).toHaveLength(0); // "%" and "_" did not act as wildcards
    const byEmail = await listLeads({ filter: "NEEDS_REVIEW", q: "NEHA@FREIGHTPULSE.COM", page: 1 });
    expect(byEmail.rows.some((r) => r.id === id)).toBe(true);
  });
});
