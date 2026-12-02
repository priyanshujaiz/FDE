// Integration test of processLead against the real Neon DB, with fake
// extract/enrich so it's deterministic and costs no LLM quota.
// Run with: npm run test:db
import { afterAll, describe, expect, it, vi } from "vitest";
import type { EnrichmentResult } from "../../lib/enrich";
import type { ExtractionResult } from "../../lib/pipeline/extract";
import type { PipelineDeps } from "../../lib/pipeline/process";
import { SAFE_FALLBACK, type ExtractedLead } from "../../lib/pipeline/schema";

const RUN = !!process.env.DATABASE_URL;

const EXTRACTED: ExtractedLead = {
  contact_name: "Aarav",
  email: "aarav@northstar.ai",
  company_name: "Northstar",
  company_domain: "northstar.ai",
  intent: "SALES",
  urgency: "MEDIUM",
  budget: "$12k",
  summary: "Needs a workflow integration.",
  confidence_score: 0.95,
  missing_fields: [],
};
const okExtraction: ExtractionResult = {
  ok: true,
  extracted: EXTRACTED,
  provider: "groq",
  attempts: [{ provider: "groq", model: "m", kind: "initial", outcome: "ok", duration_ms: 5 }],
  corrections: [],
};
const failedExtraction: ExtractionResult = {
  ok: false,
  extracted: { ...SAFE_FALLBACK },
  provider: null,
  attempts: [
    { provider: "groq", model: null, kind: "initial", outcome: "rate_limited", http_status: 429, duration_ms: 5 },
    { provider: "gemini", model: null, kind: "initial", outcome: "server_error", http_status: 503, duration_ms: 5 },
  ],
  corrections: [],
  failure_reason: "gemini server_error (503)",
};
const okEnrichment: EnrichmentResult = {
  enrichment: {
    domain_valid: true,
    is_free_email: false,
    website_live: true,
    website_status_code: 200,
    website_title: "Northstar",
    enrichment_errors: [],
  },
  detail: {
    email_domain: "northstar.ai",
    email_dns: "VALID",
    dns_result: "ok",
    website_domain: "northstar.ai",
    website_outcome: "ok",
    website_final_url: "https://www.northstar.ai/",
  },
  dns: null,
  website: null,
  duration_ms: 5,
};

describe.skipIf(!RUN)("processLead (persistence, retries, leases)", async () => {
  const { processLead } = await import("../../lib/pipeline/process");
  const { db } = await import("../../lib/db/client");
  const { leads, leadEvents } = await import("../../lib/db/schema");
  const { asc, eq, inArray } = await import("drizzle-orm");

  const tag = `itest-${crypto.randomUUID()}`;
  const created = new Set<string>();
  const input = (text: string) => ({ source: "email" as const, channel: "api" as const, rawText: `${text} [${tag}]` });
  const events = (id: string) =>
    db.select().from(leadEvents).where(eq(leadEvents.leadId, id)).orderBy(asc(leadEvents.id));
  const deps = (extract: ExtractionResult | (() => Promise<ExtractionResult>), enrich: EnrichmentResult | (() => Promise<EnrichmentResult>)) => {
    const d = {
      extract: vi.fn(typeof extract === "function" ? extract : async () => extract),
      enrich: vi.fn(typeof enrich === "function" ? enrich : async () => enrich),
      notify: vi.fn(async () => {}), // never POST from tests
    };
    return d as typeof d & PipelineDeps;
  };

  afterAll(async () => {
    if (created.size) await db.delete(leads).where(inArray(leads.id, [...created]));
  });

  it("happy path: AUTO_QUALIFIED, stage completed, lease released, full trace", async () => {
    const d = deps(okExtraction, okEnrichment);
    const r = await processLead(input("happy"), d);
    created.add(r.lead.id);
    expect(r.action).toBe("processed");
    expect(r.lead).toMatchObject({
      status: "AUTO_QUALIFIED",
      stage: "completed",
      failedStage: null,
      extractionOk: true,
      leaseToken: null,
      processingStartedAt: null,
    });
    expect(r.lead.routingChecks).toMatchObject({ identity_path: "email_mx" });
    const stages = (await events(r.lead.id)).map((e) => e.stage);
    expect(stages).toEqual(["received", "llm_attempt", "validation", "enrichment_dns", "enrichment_http", "routing"]);

    expect(d.notify).toHaveBeenCalledExactlyOnceWith(r.lead.id, "lead.auto_qualified");

    // Resubmit: duplicate, no second LLM/enrichment call.
    const again = await processLead(input("happy"), d);
    expect(again).toMatchObject({ action: "duplicate", lead: { id: r.lead.id } });
    expect(d.extract).toHaveBeenCalledTimes(1);
    expect(d.enrich).toHaveBeenCalledTimes(1);
  });

  it("LLM failure: NEEDS_REVIEW + stage failed, enrichment skipped; resubmit retries extraction on the same id", async () => {
    const d1 = deps(failedExtraction, okEnrichment);
    const r1 = await processLead(input("llm down"), d1);
    created.add(r1.lead.id);
    expect(r1.lead).toMatchObject({
      status: "NEEDS_REVIEW",
      stage: "failed",
      failedStage: "extraction",
      extractionOk: false,
      leaseToken: null,
    });
    expect(r1.lead.routingReason).toBe("LLM unavailable (gemini server_error (503))");
    expect(d1.enrich).not.toHaveBeenCalled();

    const d2 = deps(okExtraction, okEnrichment);
    const r2 = await processLead(input("llm down"), d2);
    expect(r2).toMatchObject({ action: "retried", lead: { id: r1.lead.id, status: "AUTO_QUALIFIED", stage: "completed", extractionOk: true } });
    expect(d2.extract).toHaveBeenCalledTimes(1);

    const ev = await events(r1.lead.id);
    expect(ev.filter((e) => e.stage === "llm_attempt" && e.status === "error")).toHaveLength(2); // history kept
    expect(ev.some((e) => e.stage === "dedup_hit")).toBe(true);
  });

  it("enrichment crash: FAILED, extraction kept; retry reuses it (no second LLM call)", async () => {
    const d1 = deps(okExtraction, async () => {
      throw new Error("resolver exploded");
    });
    const r1 = await processLead(input("enrich crash"), d1);
    created.add(r1.lead.id);
    expect(r1.lead).toMatchObject({
      status: "FAILED",
      stage: "failed",
      failedStage: "enrichment",
      extractionOk: true,
      leaseToken: null,
    });
    expect(r1.lead.extracted).toMatchObject({ email: "aarav@northstar.ai" }); // not lost
    expect(r1.lead.routingReason).toMatch(/Pipeline error during enrichment: resolver exploded/);
    expect((await events(r1.lead.id)).some((e) => e.stage === "pipeline" && e.status === "error")).toBe(true);

    const d2 = deps(okExtraction, okEnrichment);
    const r2 = await processLead(input("enrich crash"), d2);
    expect(r2).toMatchObject({ action: "retried", lead: { id: r1.lead.id, status: "AUTO_QUALIFIED" } });
    expect(d2.extract).not.toHaveBeenCalled();
    expect(d2.enrich).toHaveBeenCalledTimes(1);
  });

  it("no letters: REJECTED without calling the LLM", async () => {
    const d = deps(okExtraction, okEnrichment);
    // Digits-only unique text (the usual tag contains letters).
    const rawText = `!!!! ${Date.now()} ${Math.floor(Math.random() * 1e9)} ????`;
    const r = await processLead({ source: "form", channel: "api", rawText }, d);
    created.add(r.lead.id);
    expect(r.lead).toMatchObject({ status: "REJECTED", stage: "completed", extractionOk: null });
    expect(r.lead.routingReason).toBe("Input contains no alphabetic characters");
    expect(d.extract).not.toHaveBeenCalled();
    expect(d.enrich).not.toHaveBeenCalled();
  });

  it("lease lost mid-run: the slow worker writes nothing", async () => {
    let leadId = "";
    const r = await processLead(input("lease race"), {
      extract: async (rawText) => {
        const [row] = await db.select().from(leads).where(eq(leads.rawText, rawText));
        leadId = row.id;
        return okExtraction;
      },
      notify: async () => {},
      enrich: async () => {
        // Another worker re-claims the lead while we are enriching.
        await db.update(leads).set({ leaseToken: "someone-else" }).where(eq(leads.id, leadId));
        return okEnrichment;
      },
    });
    created.add(leadId);
    expect(r.action).toBe("lease_lost");
    const [row] = await db.select().from(leads).where(eq(leads.id, leadId));
    expect(row.leaseToken).toBe("someone-else"); // untouched
    expect(row.enrichment).toBeNull(); // our enrichment was NOT written
    expect(row.stage).toBe("extracted");
  });
});
