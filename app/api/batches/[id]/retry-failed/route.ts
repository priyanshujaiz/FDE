import { after } from "next/server";
import { BatchBusyError, drainBatch, getBatch, retryFailedRows } from "@/lib/batches/worker";

export const maxDuration = 300;

/** Re-queue only the final failed rows (P7); their history is kept. */
export async function POST(_req: Request, ctx: { params: Promise<{ id: string }> }) {
  const { id } = await ctx.params;
  if (!(await getBatch(id))) return Response.json({ error: "Batch not found", code: "not_found" }, { status: 404 });
  try {
    const requeued = await retryFailedRows(id);
    if (requeued > 0) after(() => drainBatch(id, 240_000).catch((e) => console.error("[batch] drain failed", e)));
    return Response.json({ requeued, batch: await getBatch(id) });
  } catch (e) {
    if (e instanceof BatchBusyError) {
      return Response.json({ error: e.message, code: "batches_busy" }, { status: 429, headers: { "Retry-After": "60" } });
    }
    throw e;
  }
}
