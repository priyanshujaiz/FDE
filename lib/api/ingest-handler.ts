import type { Lead } from "../db/schema";
import { processLead } from "../pipeline/process";
import { deliveriesForLead } from "../webhooks/deliveries";
import { clientIp, hitRateLimit } from "./rate-limit";
import { toLeadPayload } from "./serialize";
import { parseIngestBody, readJsonBody } from "./validate";

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  Response.json(body, { status, headers });

/**
 * Shared intake for POST /api/ingest (channel "api") and the dashboard's
 * POST /api/leads (channel "ui"). Same validation, pipeline and contract;
 * separate rate-limit budgets per scope (U1).
 *   201 new lead processed            (duplicate: false)
 *   200 existing completed lead        (duplicate: true)
 *   200 existing failed lead retried   (duplicate: true, retried: true)
 *   202 same lead is being processed   (Retry-After: 2; re-POST to get the result)
 *   400/413/415 invalid request, 429 rate limited, 503 pipeline failure (retryable)
 * Validation and rate limiting both happen before any LLM call.
 */
export async function handleIngest(req: Request, channel: Lead["channel"], scope: string) {
  const body = await readJsonBody(req);
  if (!body.ok) return json(body.error.status, body.error.body);
  const input = parseIngestBody(body.value);
  if (!input.ok) return json(input.error.status, input.error.body);

  const rl = await hitRateLimit(clientIp(req.headers), scope);
  const rlHeaders = { "X-RateLimit-Limit": String(rl.limit), "X-RateLimit-Remaining": String(rl.remaining) };
  if (!rl.allowed) {
    return json(
      429,
      { error: `Rate limit exceeded: ${rl.limit} requests per minute`, code: "rate_limited", retry_after: rl.retryAfter },
      { ...rlHeaders, "Retry-After": String(rl.retryAfter) },
    );
  }

  try {
    const { action, lead } = await processLead({
      source: input.value.source,
      channel,
      rawText: input.value.rawText,
      externalId: input.value.externalId,
    });

    if (action === "in_progress" || action === "lease_lost") {
      return json(
        202,
        { lead_id: lead.id, status: "PROCESSING", duplicate: true, message: "This lead is being processed; retry the same request shortly." },
        { ...rlHeaders, "Retry-After": "2" },
      );
    }

    const duplicate = action !== "processed";
    if (lead.status === "FAILED") {
      // Persisted and retryable: re-POSTing the same lead resumes it.
      return json(
        503,
        { ...toLeadPayload(lead), duplicate, error: "Processing failed; retry the same request to resume.", code: "pipeline_failed" },
        { ...rlHeaders, "Retry-After": "5" },
      );
    }
    // Outbound webhook state (queued/sent/skipped...), only when this lead has one.
    const [delivery] = await deliveriesForLead(lead.id).catch(() => []);
    return json(
      action === "processed" ? 201 : 200,
      {
        ...toLeadPayload(lead),
        duplicate,
        ...(action === "retried" ? { retried: true } : {}),
        ...(delivery ? { webhook: { event: delivery.event, status: delivery.status === "pending" ? "queued" : delivery.status } } : {}),
      },
      rlHeaders,
    );
  } catch (err) {
    // Only reachable if the DB itself is down before a lead could be stored.
    console.error(`[ingest:${channel}] unexpected error`, err);
    return json(500, { error: "Internal error; the lead was not stored. Please retry.", code: "internal_error" });
  }
}
