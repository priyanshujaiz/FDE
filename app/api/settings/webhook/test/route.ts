import { clientIp, hitRateLimit } from "@/lib/api/rate-limit";
import { readJsonBody } from "@/lib/api/validate";
import { sendTestEvent } from "@/lib/webhooks/deliveries";
import { validateWebhookUrl } from "@/lib/webhooks/format";
import { getWebhookSettings } from "@/lib/webhooks/settings";

/**
 * W8: POST a sample `lead.test` payload to the given (or saved) URL and report
 * status + duration. Creates no lead and no delivery. Rate limited (10/hour/IP)
 * so it can't be used as an open HTTP relay.
 */
export async function POST(req: Request) {
  const body = await readJsonBody(req, 4 * 1024);
  const given = body.ok && body.value && typeof (body.value as { url?: unknown }).url === "string" ? (body.value as { url: string }).url : null;
  const url = given || (await getWebhookSettings()).url;
  if (!url) return Response.json({ error: "No webhook URL to test", code: "no_url" }, { status: 400 });
  try {
    validateWebhookUrl(url);
  } catch (e) {
    return Response.json({ error: (e as Error).message, code: "invalid_url", field: "url" }, { status: 400 });
  }
  const rl = await hitRateLimit(clientIp(req.headers), "webhook-test", 10, 3600);
  if (!rl.allowed) return Response.json({ error: "Test events are limited to 10 per hour", code: "rate_limited" }, { status: 429, headers: { "Retry-After": String(rl.retryAfter) } });
  return Response.json(await sendTestEvent(url));
}
