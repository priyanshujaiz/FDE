import { createHash } from "node:crypto";
import { desc, eq } from "drizzle-orm";
import { db } from "../db/client";
import { settings, settingsAudit, WEBHOOK_EVENTS, type WebhookEvent } from "../db/schema";
import { detectKind, validateWebhookUrl, type WebhookKind } from "./format";

const KEY = "webhook";

export type WebhookSettings = {
  url: string | null; // null = disabled (the default until someone configures it)
  events: WebhookEvent[];
  kind: WebhookKind | null;
  updated_at: string | null;
};

type Stored = { url: string | null; events: WebhookEvent[] };

export async function getWebhookSettings(): Promise<WebhookSettings> {
  const [row] = await db.select().from(settings).where(eq(settings.key, KEY));
  const v = (row?.value as Stored | null) ?? { url: null, events: [...WEBHOOK_EVENTS] };
  return {
    url: v.url,
    events: v.events,
    kind: v.url ? detectKind(v.url) : null,
    updated_at: row ? row.updatedAt.toISOString() : null,
  };
}

export class SettingsError extends Error {
  constructor(public field: string, message: string) {
    super(message);
  }
}

export function parseSettingsBody(body: unknown): Stored {
  if (typeof body !== "object" || body === null) throw new SettingsError("body", "Body must be a JSON object");
  const b = body as Record<string, unknown>;
  let url: string | null = null;
  if (b.url !== null && b.url !== undefined && b.url !== "") {
    if (typeof b.url !== "string") throw new SettingsError("url", "url must be a string or null");
    try {
      url = validateWebhookUrl(b.url).href;
    } catch (e) {
      throw new SettingsError("url", (e as Error).message);
    }
  }
  const events = b.events === undefined ? [...WEBHOOK_EVENTS] : b.events;
  if (!Array.isArray(events) || events.some((e) => !(WEBHOOK_EVENTS as readonly string[]).includes(e))) {
    throw new SettingsError("events", `events must be a subset of: ${WEBHOOK_EVENTS.join(", ")}`);
  }
  return { url, events: [...new Set(events as WebhookEvent[])] };
}

/** Save + append to the audit log (W7). Affects only deliveries made after this. */
export async function saveWebhookSettings(next: Stored, ip: string): Promise<WebhookSettings> {
  const before = await getWebhookSettings();
  await db
    .insert(settings)
    .values({ key: KEY, value: next })
    .onConflictDoUpdate({ target: settings.key, set: { value: next, updatedAt: new Date() } });
  await db.insert(settingsAudit).values({
    key: KEY,
    oldValue: { url: before.url, events: before.events },
    newValue: next,
    ipHash: createHash("sha256").update(`settings:${ip}`).digest("hex").slice(0, 16),
  });
  return getWebhookSettings();
}

export async function recentChanges(limit = 5) {
  const rows = await db.select().from(settingsAudit).where(eq(settingsAudit.key, KEY)).orderBy(desc(settingsAudit.at)).limit(limit);
  return rows.map((r) => ({
    at: r.at,
    from: (r.oldValue as Stored | null)?.url ?? null,
    to: (r.newValue as Stored | null)?.url ?? null,
    ip_hash: r.ipHash,
  }));
}
