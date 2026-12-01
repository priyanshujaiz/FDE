import { sql } from "drizzle-orm";
import { connection } from "next/server";
import { db } from "@/lib/db/client";

// Liveness + DB connectivity check. `connection()` opts out of build-time
// prerendering so this always runs per request.
export async function GET() {
  await connection();
  const started = Date.now();
  try {
    await db.execute(sql`select 1`);
    return Response.json({ ok: true, db: "up", db_latency_ms: Date.now() - started });
  } catch (err) {
    console.error("[health] db check failed", err);
    return Response.json({ ok: false, db: "down" }, { status: 503 });
  }
}
