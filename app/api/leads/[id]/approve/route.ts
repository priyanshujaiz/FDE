import { readOptionalJson, reviewResponse, type IdContext } from "@/lib/api/review-http";
import { getLeadDetail } from "@/lib/leads/queries";
import { approveLead, parseNote } from "@/lib/leads/review";

/** NEEDS_REVIEW -> APPROVED (atomic; 409 with current_status if someone else acted). */
export async function POST(req: Request, ctx: IdContext) {
  const body = await readOptionalJson(req);
  if (!body.ok) return body.res;
  const { id } = await ctx.params;
  return reviewResponse(async () => ({ ...(await approveLead(id, parseNote(body.value))), lead: await getLeadDetail(id) }));
}

// Approve fires lead.approved; its background delivery (with retries) needs ~50s.
export const maxDuration = 90;
