// Manual live check of enrichment (real DNS + HTTP).
// Usage: npm run try:enrich                        (built-in cases)
//        npm run try:enrich -- you@acme.io acme.io (email, company_domain; "-" for none)
import { enrich } from "../lib/enrich";

const CASES: [label: string, email: string | null, domain: string | null][] = [
  ["business (FreightPulse)", "neha@freightpulse.com", "freightpulse.com"],
  ["business (Northstar)", "aarav@northstar.ai", "northstar.ai"],
  ["free email, no domain", "doc.rahul99@gmail.com", null],
  ["null MX (example.com)", "a@example.com", "example.com"],
  ["NXDOMAIN", "x@this-domain-does-not-exist-9f3k2.com", "this-domain-does-not-exist-9f3k2.com"],
  ["redirect chain (github.com)", null, "github.com"],
  ["SSRF: DNS -> 127.0.0.1", null, "127.0.0.1.nip.io"],
  ["SSRF: DNS -> metadata", null, "169.254.169.254.nip.io"],
  ["SSRF: DNS -> 10.x", null, "10.0.0.1.nip.io"],
  ["nothing to check", null, null],
];

async function main() {
  const [e, d] = process.argv.slice(2);
  const cases: typeof CASES = e
    ? [["custom", e === "-" ? null : e, d && d !== "-" ? d : null]]
    : CASES;

  for (const [label, email, company_domain] of cases) {
    const r = await enrich({ email, company_domain });
    const en = r.enrichment;
    console.log(`\n=== ${label} (${r.duration_ms}ms)`);
    console.log(
      `domain_valid=${en.domain_valid} free=${en.is_free_email} live=${en.website_live} status=${en.website_status_code} title=${JSON.stringify(en.website_title)}`,
    );
    if (r.dns) console.log(`  dns: ${r.dns.outcome} mx=[${r.dns.mx.slice(0, 2).join(", ")}] attempts=${r.dns.attempts} (${r.dns.duration_ms}ms)`);
    if (r.website) {
      console.log(`  web: ${r.website.outcome} final=${r.website.final_url} (${r.website.duration_ms}ms)`);
      for (const h of r.website.hops) console.log(`     ${h.status ?? "ERR"} ${h.url}${h.error ? ` - ${h.error}` : ""}`);
    }
    for (const err of en.enrichment_errors) console.log(`  ! ${err}`);
  }
}

main();
