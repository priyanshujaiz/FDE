import { connection } from "next/server";
import { clientIp, hitRateLimit } from "@/lib/api/rate-limit";
import { reviewResponse, type IdContext } from "@/lib/api/review-http";
import { readJsonBody } from "@/lib/api/validate";
import { getLeadDetail } from "@/lib/leads/queries";
import { editLead } from "@/lib/leads/review";

export const maxDuration = 60;

/** Drawer: lead + original/edited extraction + evidence + audit events + allowed actions. */
export async function GET(_req: Request, ctx: IdContext) {
  await connection();
  const lead = await getLeadDetail((await ctx.params).id);
  return lead
    ? Response.json(lead)
    : Response.json({ error: "Lead not found", code: "not_found" }, { status: 404 });
}

/** Reviewer edits (U2/U3). Re-enrichment makes live DNS/HTTP calls, so it is rate limited. */
export async function PATCH(req: Request, ctx: IdContext) {
  const body = await readJsonBody(req, 8 * 1024);
  if (!body.ok) return Response.json(body.error.body, { status: body.error.status });
  const rl = await hitRateLimit(clientIp(req.headers), "ui");
  if (!rl.allowed) {
    return Response.json({ error: "Rate limit exceeded", code: "rate_limited" }, { status: 429, headers: { "Retry-After": String(rl.retryAfter) } });
  }
  const { id } = await ctx.params;
  return reviewResponse(async () => ({ ...(await editLead(id, body.value)), lead: await getLeadDetail(id) }));
}
