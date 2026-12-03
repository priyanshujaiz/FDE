/**
 * Demo data for evaluators, produced by the REAL pipeline through the public
 * API (nothing is hardcoded or written to the DB directly). Safe to re-run:
 * identical texts are deduplicated.
 *
 *   npm run seed:demo -- --target prod|local|<url>
 */
const t = process.argv[process.argv.indexOf("--target") + 1] ?? "local";
const BASE = t === "prod" ? "https://fde-eta-one.vercel.app" : t === "local" ? "http://localhost:3123" : t;

async function call(method: string, path: string, json?: unknown, body?: BodyInit) {
  for (;;) {
    const res = await fetch(BASE + path, {
      method,
      headers: json !== undefined ? { "content-type": "application/json" } : {},
      body: json !== undefined ? JSON.stringify(json) : body,
    });
    const data = await res.json().catch(() => ({}));
    if (res.status === 429) {
      await new Promise((r) => setTimeout(r, (Number(res.headers.get("retry-after") ?? 10) + 1) * 1000));
      continue;
    }
    return { status: res.status, data };
  }
}
const log = (label: string, r: { status: number; data: Record<string, unknown> }) =>
  console.log(`${label.padEnd(34)} ${r.status} ${r.data.status ?? r.data.code ?? ""}`);

// 1. New leads (API and dashboard channels)
const linear = await call("POST", "/api/ingest", {
  source: "email",
  raw_text: "Hi team, Sara from Linear here (sara@linear.app). We'd like an AI agent to triage our support inbox, budget around $25k, ideally live next month.",
});
log("Linear (business email)", linear);
const partner = await call("POST", "/api/leads", {
  source: "dm",
  raw_text: "Partnership idea: we resell CRM tooling to logistics firms in Pune and want to bundle your agents. Sameer, sameer@crmhub.in",
});
log("CRM reseller (partnership)", partner);
const salon = await call("POST", "/api/ingest", {
  source: "form",
  raw_text: "hey, i run 3 salons and want a whatsapp booking bot. budget maybe 2k? reach me at glossbar.salons@gmail.com",
});
log("Salon owner (free email)", salon);

// 2. A reviewer edit: fills in details, router re-runs as a recommendation only
if (salon.data.status === "NEEDS_REVIEW") {
  const edit = await call("PATCH", `/api/leads/${salon.data.lead_id}`, { company_name: "Glossbar Salons", budget: "$2k", urgency: "MEDIUM" });
  console.log(`${"  edited (company, budget, urgency)".padEnd(34)} ${edit.status} recommends ${edit.data.recommendation?.status ?? "-"}`);
}

// 3. A reviewer approval with a note (the PS clinic sample, free email -> review)
const clinic = await call("POST", "/api/ingest", {
  source: "email",
  raw_text: "hey do u guys build custom ai agents? we might need one for our clinic soon, let me know pricing. reach me at doc.rahul99@gmail.com",
});
if (clinic.data.status === "NEEDS_REVIEW") {
  log("Clinic lead approved by reviewer", await call("POST", `/api/leads/${clinic.data.lead_id}/approve`, { note: "Clinic chain, worth a call despite the Gmail address" }));
} else console.log(`Clinic lead already ${clinic.data.status}`);

// 4. A small CSV batch with one invalid row and one in-file duplicate
const csv = [
  "source,raw_text,external_id",
  `email,"Hello, Priya from Freshworks (priya@freshworks.com). Looking for an AI agent for our onboarding team, budget $18k.",demo-1`,
  `form,"WIN A FREE IPHONE!!! claim now at prize-giveaway.biz",demo-2`,
  `sms,"this row has an unknown source",demo-3`,
  `dm,"our dashboard export has been broken since yesterday, please help",demo-4`,
  `email,"hello, priya from freshworks (priya@freshworks.com). looking for an AI agent for our onboarding team, budget $18k.",demo-5`,
].join("\n");
const form = new FormData();
form.append("file", new Blob([csv], { type: "text/csv" }), "demo-leads.csv");
const up = await call("POST", "/api/batches", undefined, form);
console.log(`${"CSV batch demo-leads.csv".padEnd(34)} ${up.status} ${JSON.stringify(up.data.counts?.states ?? up.data.code)}`);
if (up.status === 201) {
  for (let i = 0; i < 60; i++) {
    await new Promise((r) => setTimeout(r, 3000));
    const b = await call("GET", `/api/batches/${up.data.batch_id}`);
    if (b.data.status !== "processing") {
      console.log(`  batch ${b.data.status}: ${JSON.stringify(b.data.counts.states)} results ${JSON.stringify(b.data.counts.results)}`);
      break;
    }
    if (i % 3 === 2) await call("POST", `/api/batches/${up.data.batch_id}/tick`);
  }
}
