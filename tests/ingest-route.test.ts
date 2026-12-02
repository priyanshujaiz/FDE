import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Lead } from "../lib/db/schema";

// The handler's collaborators are mocked: this tests the HTTP contract only.
const processLead = vi.fn();
const hitRateLimit = vi.fn();
vi.mock("@/lib/pipeline/process", () => ({ processLead: (...a: unknown[]) => processLead(...a) }));
vi.mock("@/lib/api/rate-limit", () => ({
  clientIp: () => "1.2.3.4",
  hitRateLimit: (...a: unknown[]) => hitRateLimit(...a),
}));

const deliveriesForLead = vi.fn(async (): Promise<{ event: string; status: string }[]> => []);
vi.mock("@/lib/webhooks/deliveries", () => ({ deliveriesForLead: () => deliveriesForLead() }));

const { POST } = await import("../app/api/ingest/route");

const lead = (o: Partial<Lead> = {}): Lead =>
  ({
    id: "lead-1",
    status: "AUTO_QUALIFIED",
    extracted: { email: "a@b.io", missing_fields: [] },
    extractedEdited: null,
    enrichment: { domain_valid: true, is_free_email: false, website_live: true, website_status_code: 200, website_title: "B", enrichment_errors: [] },
    routingReason: "SALES intent",
    extractionOk: true,
    ...o,
  }) as Lead;

const post = (body: unknown, type = "application/json") =>
  POST(new Request("http://x/api/ingest", { method: "POST", headers: { "content-type": type }, body: typeof body === "string" ? body : JSON.stringify(body) }));

const valid = { source: "email", raw_text: "Need a quote, a@b.io" };

beforeEach(() => {
  processLead.mockReset();
  hitRateLimit.mockReset().mockResolvedValue({ allowed: true, limit: 10, remaining: 9, retryAfter: 30 });
});

describe("POST /api/ingest", () => {
  it("201 + PS shape + duplicate:false for a new lead", async () => {
    processLead.mockResolvedValue({ action: "processed", lead: lead() });
    const res = await post(valid);
    expect(res.status).toBe(201);
    const b = await res.json();
    expect(Object.keys(b)).toEqual(["lead_id", "status", "extracted", "enrichment", "routing_reason", "duplicate"]);
    expect(b).toMatchObject({ lead_id: "lead-1", status: "AUTO_QUALIFIED", duplicate: false });
    expect(processLead).toHaveBeenCalledWith({ source: "email", channel: "api", rawText: valid.raw_text, externalId: null });
  });

  it("reports the outbound webhook state when the lead has a delivery", async () => {
    processLead.mockResolvedValue({ action: "processed", lead: lead() });
    deliveriesForLead.mockResolvedValueOnce([{ event: "lead.auto_qualified", status: "pending" }]);
    const b = await (await post(valid)).json();
    expect(b.webhook).toEqual({ event: "lead.auto_qualified", status: "queued" });
  });

  it("200 + duplicate:true for an existing completed lead", async () => {
    processLead.mockResolvedValue({ action: "duplicate", lead: lead() });
    const res = await post(valid);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ duplicate: true });
  });

  it("200 + duplicate:true + retried:true for a retried failed lead", async () => {
    processLead.mockResolvedValue({ action: "retried", lead: lead({ status: "NEEDS_REVIEW" }) });
    const res = await post(valid);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ duplicate: true, retried: true, status: "NEEDS_REVIEW" });
  });

  it.each(["in_progress", "lease_lost"])("202 + Retry-After for %s", async (action) => {
    processLead.mockResolvedValue({ action, lead: lead({ status: "PROCESSING" }) });
    const res = await post(valid);
    expect(res.status).toBe(202);
    expect(res.headers.get("retry-after")).toBe("2");
    expect(await res.json()).toMatchObject({ lead_id: "lead-1", status: "PROCESSING", duplicate: true });
  });

  it("503 for a persisted technical failure (retryable)", async () => {
    processLead.mockResolvedValue({ action: "processed", lead: lead({ status: "FAILED", routingReason: "Pipeline error during enrichment: x" }) });
    const res = await post(valid);
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ lead_id: "lead-1", status: "FAILED", code: "pipeline_failed" });
  });

  it("fills a full enrichment object when enrichment was skipped", async () => {
    processLead.mockResolvedValue({ action: "processed", lead: lead({ status: "NEEDS_REVIEW", enrichment: null, extractionOk: false }) });
    const b = await (await post(valid)).json();
    expect(b.enrichment).toEqual({
      domain_valid: false,
      is_free_email: false,
      website_live: false,
      website_status_code: null,
      website_title: null,
      enrichment_errors: ["enrichment skipped: extraction failed"],
    });
  });

  it("429 with Retry-After when rate limited, and the pipeline is never called", async () => {
    hitRateLimit.mockResolvedValue({ allowed: false, limit: 10, remaining: 0, retryAfter: 17 });
    const res = await post(valid);
    expect(res.status).toBe(429);
    expect(res.headers.get("retry-after")).toBe("17");
    expect(processLead).not.toHaveBeenCalled();
  });

  it("invalid requests never reach the rate limiter or the pipeline", async () => {
    expect((await post({ source: "email" })).status).toBe(400);
    expect((await post({ source: "email", raw_text: "   " })).status).toBe(400);
    expect((await post("{bad json")).status).toBe(400);
    expect((await post(valid, "text/plain")).status).toBe(415);
    expect(hitRateLimit).not.toHaveBeenCalled();
    expect(processLead).not.toHaveBeenCalled();
  });

  it("500 without leaking internals if the DB is down", async () => {
    processLead.mockRejectedValue(new Error("connect ECONNREFUSED postgres://user:secret@host"));
    const res = await post(valid);
    expect(res.status).toBe(500);
    expect(JSON.stringify(await res.json())).not.toMatch(/secret|postgres/);
  });
});
