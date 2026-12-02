import { connection } from "next/server";
import { getBatch } from "@/lib/batches/worker";

/** Batch progress + per-row states, derived from persisted rows. */
export async function GET(_req: Request, ctx: { params: Promise<{ id: string }> }) {
  await connection();
  const batch = await getBatch((await ctx.params).id);
  return batch ? Response.json(batch) : Response.json({ error: "Batch not found", code: "not_found" }, { status: 404 });
}
