import { readOptionalJson, reviewResponse, type IdContext } from "@/lib/api/review-http";
import { getLeadDetail } from "@/lib/leads/queries";
import { rejectLead, parseNote } from "@/lib/leads/review";

/** NEEDS_REVIEW | FAILED -> REJECTED, optional reason (atomic; 409 with current_status if someone else acted). */
export async function POST(req: Request, ctx: IdContext) {
  const body = await readOptionalJson(req);
  if (!body.ok) return body.res;
  const { id } = await ctx.params;
  return reviewResponse(async () => ({ ...(await rejectLead(id, parseNote(body.value))), lead: await getLeadDetail(id) }));
}
