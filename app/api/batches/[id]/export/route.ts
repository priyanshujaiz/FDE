import { connection } from "next/server";
import { csvResponse, toCsv } from "@/lib/csv/write";
import { BATCH_EXPORT_COLUMNS, exportBatchRows, getBatch } from "@/lib/batches/worker";

/** X3: per-row batch results as CSV. */
export async function GET(_req: Request, ctx: { params: Promise<{ id: string }> }) {
  await connection();
  const { id } = await ctx.params;
  const batch = await getBatch(id);
  if (!batch) return Response.json({ error: "Batch not found", code: "not_found" }, { status: 404 });
  const name = batch.filename.replace(/\.csv$/i, "");
  return csvResponse(toCsv(BATCH_EXPORT_COLUMNS, await exportBatchRows(id)), `${name}-results.csv`);
}
