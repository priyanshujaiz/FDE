// Live end-to-end run: real LLM + DNS + HTTP + Neon.
// Usage: npm run try:pipeline              (PS samples; resubmits are dedup hits)
//        npm run try:pipeline -- --fresh   (delete these sample leads first)
//        npm run try:pipeline -- "text"    (one custom lead)
import { asc, eq, inArray } from "drizzle-orm";
import { db } from "../lib/db/client";
import { leadEvents, leads } from "../lib/db/schema";
import { contentHash } from "../lib/pipeline/normalize";
import { processLead } from "../lib/pipeline/process";

const SAMPLES = [
  "fwd: hi!! got your contact from a friend. we run a 40-person logistics startup called FreightPulse (freightpulse.com) and our ops team is drowning in manual whatsapp orders. can we hop on a call this week? need to fix this before Q1. - Neha, neha@freightpulse.com",
  "hey do u guys build custom ai agents? we might need one for our clinic soon, let me know pricing. reach me at doc.rahul99@gmail.com",
  "Hi, I'm Aarav from Northstar Robotics (northstar.ai). Need a custom workflow integration by next month, budget $12k. Reach me at aarav@northstar.ai",
  "BUY CHEAP FOLLOWERS NOW CLICK HERE!!!",
  "looking for help with a billing bug on our account, no email attached",
  "!!!! 1234 ????",
];

async function main() {
  const args = process.argv.slice(2);
  const fresh = args.includes("--fresh");
  const custom = args.filter((a) => a !== "--fresh").join(" ").trim();
  const texts = custom ? [custom] : SAMPLES;

  if (fresh) {
    const n = await db.delete(leads).where(inArray(leads.contentHash, texts.map(contentHash))).returning({ id: leads.id });
    console.log(`(--fresh: deleted ${n.length} existing sample leads)`);
  }

  for (const text of texts) {
    const t0 = Date.now();
    const { action, lead } = await processLead({ source: "email", channel: "api", rawText: text });
    console.log(`\n=== ${action.toUpperCase()} in ${Date.now() - t0}ms: ${text.slice(0, 70)}...`);
    console.log(`  id=${lead.id}`);
    console.log(`  status=${lead.status} stage=${lead.stage}${lead.failedStage ? `/${lead.failedStage}` : ""} extraction_ok=${lead.extractionOk}`);
    console.log(`  reason: ${lead.routingReason}`);
    const ev = await db.select().from(leadEvents).where(eq(leadEvents.leadId, lead.id)).orderBy(asc(leadEvents.id));
    for (const e of ev) {
      const d = (e.detail ?? {}) as Record<string, unknown>;
      const brief = d.result ?? d.outcome ?? d.status ?? d.action ?? d.reason ?? "";
      console.log(`    ${e.stage.padEnd(16)} ${e.status.padEnd(7)} ${String(brief).padEnd(22)} ${e.durationMs != null ? `${e.durationMs}ms` : ""}`);
    }
  }
}

main().then(() => process.exit(0));
