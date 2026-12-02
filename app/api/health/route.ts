import { sql } from "drizzle-orm";
import { connection } from "next/server";
import { db } from "@/lib/db/client";
import { budgetState } from "@/lib/llm/pace";
import { getWebhookSettings } from "@/lib/webhooks/settings";

/**
 * G7: liveness + operational state for the dashboard banner and for evaluators.
 * Never includes secrets, connection strings or the webhook URL.
 */
export async function GET() {
  await connection();
  const version = process.env.VERCEL_GIT_COMMIT_SHA?.slice(0, 7) ?? "local";
  const started = Date.now();
  try {
    await db.execute(sql`select 1`);
  } catch (err) {
    console.error("[health] db check failed", err);
    return Response.json({ ok: false, db: { status: "down" }, version }, { status: 503 });
  }
  const dbLatency = Date.now() - started;

  const [groq, gemini, webhook] = await Promise.all([
    budgetState("groq").catch(() => null),
    budgetState("gemini").catch(() => null),
    getWebhookSettings().catch(() => null),
  ]);
  const view = (b: Awaited<ReturnType<typeof budgetState>> | null) =>
    b && {
      available: b.available,
      daily_exhausted: b.dailyExhausted,
      reason: b.reason,
      resets_in_s: Math.ceil(b.resetInMs / 1000),
      used: b.usage,
      limits: b.limits,
    };
  return Response.json({
    ok: true,
    version,
    db: { status: "up", latency_ms: dbLatency },
    llm: { groq: view(groq), gemini: view(gemini) },
    webhook_configured: !!webhook?.url,
  });
}
