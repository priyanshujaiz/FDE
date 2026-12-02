import { clientIp, hitRateLimit } from "@/lib/api/rate-limit";
import { toLeadPayload } from "@/lib/api/serialize";
import { parseIngestBody, readJsonBody } from "@/lib/api/validate";
import { processLead } from "@/lib/pipeline/process";

// Worst case ~35s (24s LLM budget + enrichment + DB); headroom, well under the 300s cap.
export const maxDuration = 60;

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  Response.json(body, { status, headers });

/**
 * Public webhook ingest (no auth, PS 3).
 *   201 new lead processed            (duplicate: false)
 *   200 existing completed lead        (duplicate: true)
 *   200 existing failed lead retried   (duplicate: true, retried: true)
 *   202 same lead is being processed   (Retry-After: 2; re-POST to get the result)
 *   400/413/415 invalid request, 429 rate limited, 503 pipeline failure (retryable)
 * Validation and rate limiting both happen before any LLM call.
 */
export async function POST(req: Request) {
  const body = await readJsonBody(req);
  if (!body.ok) return json(body.error.status, body.error.body);
  const input = parseIngestBody(body.value);
  if (!input.ok) return json(input.error.status, input.error.body);

  const rl = await hitRateLimit(clientIp(req.headers));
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
      channel: "api",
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
    return json(
      action === "processed" ? 201 : 200,
      { ...toLeadPayload(lead), duplicate, ...(action === "retried" ? { retried: true } : {}) },
      rlHeaders,
    );
  } catch (err) {
    // Only reachable if the DB itself is down before a lead could be stored.
    console.error("[ingest] unexpected error", err);
    return json(500, { error: "Internal error; the lead was not stored. Please retry.", code: "internal_error" });
  }
}
