import { validateUrl } from "../enrich/ssrf";
import type { LeadPayload } from "../api/serialize";

export type WebhookKind = "slack" | "discord" | "generic";

export class WebhookUrlError extends Error {}

/**
 * W2: https only, port 443 only, and the same static SSRF checks as enrichment
 * (no IP hosts, no credentials, valid public hostname). The resolved IP is
 * checked again at connect time by the shared ssrfAgent.
 */
export function validateWebhookUrl(raw: string): URL {
  if (typeof raw !== "string" || raw.length > 2048) throw new WebhookUrlError("URL must be at most 2048 characters");
  let url: URL;
  try {
    url = validateUrl(raw.trim());
  } catch (e) {
    throw new WebhookUrlError((e as Error).message);
  }
  if (url.protocol !== "https:") throw new WebhookUrlError("Webhook URL must use https://");
  if (url.port !== "" && url.port !== "443") throw new WebhookUrlError("Webhook URL must use the default https port (443)");
  return url;
}

export function detectKind(url: string): WebhookKind {
  const u = new URL(url);
  if (u.hostname === "hooks.slack.com" && u.pathname.startsWith("/services/")) return "slack";
  if (/^(ptb\.|canary\.)?(discord|discordapp)\.com$/.test(u.hostname) && u.pathname.startsWith("/api/webhooks/")) return "discord";
  return "generic";
}

export type WebhookEnvelope = {
  event: "lead.auto_qualified" | "lead.approved" | "lead.test";
  delivery_id: string;
  occurred_at: string;
  dashboard_url: string;
  lead: LeadPayload;
  review?: { reviewer: string; note: string | null; reviewed_at: string | null };
  test?: true;
};

const EVENT_TITLE: Record<WebhookEnvelope["event"], string> = {
  "lead.auto_qualified": "New auto-qualified lead",
  "lead.approved": "Lead approved by a reviewer",
  "lead.test": "Test event from Lead Triage",
};

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
// Untrusted lead text must not become Slack links/mentions (<!channel>, <url|x>).
const slackEscape = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

function facts(e: WebhookEnvelope) {
  const x = e.lead.extracted;
  return {
    who: [x.contact_name, x.company_name].filter(Boolean).join(" · ") || "Unknown sender",
    email: x.email ?? "—",
    domain: x.company_domain ?? "—",
    intent: `${x.intent} · ${x.urgency} urgency · confidence ${x.confidence_score.toFixed(2)}`,
    budget: x.budget ?? "—",
    summary: x.summary,
    reason: e.lead.routing_reason || "—",
    link: `${e.dashboard_url}/?lead=${encodeURIComponent(e.lead.lead_id)}`,
  };
}

/** Body to POST for each destination kind (W3). Generic gets the full structured envelope. */
export function buildBody(kind: WebhookKind, e: WebhookEnvelope): unknown {
  if (kind === "generic") return e;
  const f = facts(e);
  const title = `${EVENT_TITLE[e.event]}${e.test ? " (test)" : ""}`;

  if (kind === "slack") {
    const t = (s: string) => slackEscape(clip(s, 1500));
    return {
      text: `${title}: ${t(f.who)}`,
      blocks: [
        { type: "header", text: { type: "plain_text", text: clip(title, 150) } },
        {
          type: "section",
          text: { type: "mrkdwn", text: `*${t(f.who)}*\n${t(f.summary)}` },
          fields: [
            { type: "mrkdwn", text: `*Email*\n${t(f.email)}` },
            { type: "mrkdwn", text: `*Domain*\n${t(f.domain)}` },
            { type: "mrkdwn", text: `*Intent*\n${t(f.intent)}` },
            { type: "mrkdwn", text: `*Budget*\n${t(f.budget)}` },
          ],
        },
        { type: "context", elements: [{ type: "mrkdwn", text: `Why: ${t(f.reason)}` }] },
        { type: "actions", elements: [{ type: "button", text: { type: "plain_text", text: "Open lead" }, url: f.link }] },
      ],
    };
  }

  // Discord: never let lead text ping @everyone / @here / users.
  return {
    content: clip(`**${title}**`, 2000),
    allowed_mentions: { parse: [] },
    embeds: [
      {
        title: clip(f.who, 256),
        url: f.link,
        description: clip(f.summary, 4000),
        color: e.event === "lead.approved" ? 0x0ea5e9 : 0x10b981,
        fields: [
          { name: "Email", value: clip(f.email, 1024), inline: true },
          { name: "Domain", value: clip(f.domain, 1024), inline: true },
          { name: "Budget", value: clip(f.budget, 1024), inline: true },
          { name: "Intent", value: clip(f.intent, 1024) },
          { name: "Why", value: clip(f.reason, 1024) },
        ],
        timestamp: e.occurred_at,
      },
    ],
  };
}

export function appUrl(): string {
  if (process.env.APP_URL) return process.env.APP_URL.replace(/\/$/, "");
  if (process.env.VERCEL_PROJECT_PRODUCTION_URL) return `https://${process.env.VERCEL_PROJECT_PRODUCTION_URL}`;
  return "http://localhost:3000";
}
