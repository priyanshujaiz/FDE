import { connection } from "next/server";
import { clientIp, hitRateLimit } from "@/lib/api/rate-limit";
import { readJsonBody } from "@/lib/api/validate";
import { getWebhookSettings, parseSettingsBody, recentChanges, saveWebhookSettings, SettingsError } from "@/lib/webhooks/settings";

export async function GET() {
  await connection();
  const [settings, changes] = await Promise.all([getWebhookSettings(), recentChanges(5)]);
  return Response.json({ ...settings, recent_changes: changes });
}

/**
 * W7: open to everyone (no auth). Mitigations only: validation, an audit log
 * with hashed IPs, and 5 changes per hour per IP. Affects future deliveries only.
 */
export async function PUT(req: Request) {
  const body = await readJsonBody(req, 4 * 1024);
  if (!body.ok) return Response.json(body.error.body, { status: body.error.status });
  let next;
  try {
    next = parseSettingsBody(body.value);
  } catch (e) {
    if (e instanceof SettingsError) return Response.json({ error: e.message, code: "invalid_settings", field: e.field }, { status: 400 });
    throw e;
  }
  const ip = clientIp(req.headers);
  const rl = await hitRateLimit(ip, "settings", 5, 3600);
  if (!rl.allowed) {
    return Response.json({ error: "Settings can be changed 5 times per hour", code: "rate_limited" }, { status: 429, headers: { "Retry-After": String(rl.retryAfter) } });
  }
  const saved = await saveWebhookSettings(next, ip);
  return Response.json({ ...saved, recent_changes: await recentChanges(5) });
}
