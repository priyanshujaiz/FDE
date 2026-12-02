import { clientIp, hitRateLimit } from "@/lib/api/rate-limit";
import { reviewResponse, type IdContext } from "@/lib/api/review-http";
import { getLeadDetail } from "@/lib/leads/queries";
import { retryLead } from "@/lib/leads/review";

export const maxDuration = 120; // pipeline (~35s worst) + background webhook with retries (~50s)

/** Re-run a failed lead through the pipeline (same lease mechanism, same id). Calls the LLM: rate limited. */
export async function POST(req: Request, ctx: IdContext) {
  const rl = await hitRateLimit(clientIp(req.headers), "ui");
  if (!rl.allowed) {
    return Response.json({ error: "Rate limit exceeded", code: "rate_limited" }, { status: 429, headers: { "Retry-After": String(rl.retryAfter) } });
  }
  const { id } = await ctx.params;
  return reviewResponse(async () => {
    const r = await retryLead(id);
    return { action: r.action, lead: await getLeadDetail(id) };
  });
}
