import { drainBatch, getBatch } from "@/lib/batches/worker";

// 25s of work + headroom for a row that started near the end (worst case ~35s).
export const maxDuration = 60;

/**
 * Browser-driven worker step (P1). Idempotent and safe to call repeatedly:
 * if after() (or another tab) holds the driver lease this returns at once;
 * if that driver died, this call takes over.
 */
export async function POST(_req: Request, ctx: { params: Promise<{ id: string }> }) {
  const { id } = await ctx.params;
  const before = await getBatch(id);
  if (!before) return Response.json({ error: "Batch not found", code: "not_found" }, { status: 404 });
  const drive = before.status === "processing" ? await drainBatch(id, 25_000) : { drove: false, processed: 0 };
  return Response.json({ ...drive, batch: await getBatch(id) });
}
