import { connection } from "next/server";
import { handleIngest } from "@/lib/api/ingest-handler";
import { listLeads, parseListParams } from "@/lib/leads/queries";

export const maxDuration = 120; // pipeline (~35s worst) + background webhook with retries (~50s)

/** Dashboard table: ?status=&q=&page= (server-side filter, search, pagination). */
export async function GET(req: Request) {
  await connection();
  return Response.json(await listLeads(parseListParams(new URL(req.url).searchParams)));
}

/** Dashboard intake form (U1): same validation + pipeline as /api/ingest, channel "ui". */
export function POST(req: Request) {
  return handleIngest(req, "ui", "ui");
}
