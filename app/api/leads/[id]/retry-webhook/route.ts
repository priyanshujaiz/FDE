import { clientIp, hitRateLimit } from "@/lib/api/rate-limit";
import { getLeadDetail } from "@/lib/leads/queries";
import { DeliveryError, retryWebhook } from "@/lib/webhooks/deliveries";

export const maxDuration = 30;

/** W6: one immediate attempt for failed / skipped / stalled deliveries (never a succeeded one). */
export async function POST(req: Request, ctx: { params: Promise<{ id: string }> }) {
  const rl = await hitRateLimit(clientIp(req.headers), "ui");
  if (!rl.allowed) return Response.json({ error: "Rate limit exceeded", code: "rate_limited" }, { status: 429, headers: { "Retry-After": String(rl.retryAfter) } });
  const { id } = await ctx.params;
  try {
    const deliveries = await retryWebhook(id);
    return Response.json({ deliveries: deliveries.map((d) => d && { status: d.status, attempts: d.attempts, last_status_code: d.lastStatusCode, last_error: d.lastError }), lead: await getLeadDetail(id) });
  } catch (e) {
    if (e instanceof DeliveryError) return Response.json({ error: e.message, code: e.status === 404 ? "not_found" : "conflict" }, { status: e.status });
    throw e;
  }
}
