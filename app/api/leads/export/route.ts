import { connection } from "next/server";
import { clientIp, hitRateLimit } from "@/lib/api/rate-limit";
import { csvResponse, toCsv } from "@/lib/csv/write";
import { exportLeads, LEAD_EXPORT_COLUMNS } from "@/lib/leads/export";
import { parseListParams } from "@/lib/leads/queries";

/** X1: CSV of the current dashboard view (?status=&q=&webhook=), all pages, max 5,000 rows. */
export async function GET(req: Request) {
  await connection();
  const rl = await hitRateLimit(clientIp(req.headers), "export", 20);
  if (!rl.allowed) return Response.json({ error: "Too many exports, try again shortly", code: "rate_limited" }, { status: 429, headers: { "Retry-After": String(rl.retryAfter) } });
  const p = parseListParams(new URL(req.url).searchParams);
  const rows = await exportLeads(p);
  const view = [p.filter === "all" ? "all" : p.filter.toLowerCase(), p.webhook ? "webhook-failed" : "", p.q ? "search" : ""].filter(Boolean).join("-");
  return csvResponse(toCsv(LEAD_EXPORT_COLUMNS, rows), `leads-${view}-${new Date().toISOString().slice(0, 10)}.csv`);
}
