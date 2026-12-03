# Lead Intake & Triage Pipeline

**Live:** https://fde-eta-one.vercel.app (no login). It takes messy leads from a form, a CSV or a webhook, extracts the fields with an LLM, verifies them with live DNS/MX and website checks, and routes them with deterministic rules to `AUTO_QUALIFIED`, `NEEDS_REVIEW` or `REJECTED`. Every step is in an audit trail. Design decisions are in [DECISIONS.md](DECISIONS.md).

## Try it

- **Form:** click a sample (Northstar, FreightPulse or Spam), then **Process lead**. Clicking a sample a second time shows deduplication.
- **Review:** open any lead to see the raw input, extraction, evidence, routing checks and timeline. For a lead in *Needs review* you can edit fields, **Approve** or **Reject**.
- **CSV:** **Upload CSV**, using the template in the dialog. Progress and per-row status appear live. **Batches** lists past uploads.
- **Webhook:** **Webhook** → paste a [webhook.site](https://webhook.site) URL → **Send test event** → **Save**. Auto-qualified and approved leads are POSTed from then on; failures are retried and can be re-sent from the lead.
- **Export:** **Export** downloads the current filter and search as CSV.

## API

```bash
curl -X POST https://fde-eta-one.vercel.app/api/ingest \
  -H "Content-Type: application/json" \
  -d '{
    "source": "email",
    "raw_text": "Hey team, I am Rohan from Acme Logistics (rohan@acmelogistics.io). Looking to automate our invoice processing ASAP. Budget around $8k, need something live next month."
  }'
```

`source` is one of `email`, `form`, `dm`, `transcript`. `external_id` is optional. The response is the PS shape (`lead_id`, `status`, `extracted`, `enrichment`, `routing_reason`) plus `duplicate`.

| Code | Meaning |
|---|---|
| `201` / `200` | New lead / duplicate (no new LLM call) |
| `202` | The same lead is processing right now; retry after `Retry-After` |
| `400` / `413` / `415` | Invalid field (`{error, code, field}`) / too large / not JSON |
| `429` / `503` | Rate limit (10/min/IP) / pipeline failure (lead saved; send again to resume) |

## Free-tier limits

Groq allows 8k tokens/min and 1,000 requests/day, which is about 6 leads/min; Gemini, the fallback, allows 20 requests/day. When the budget is used up, a banner says so: new leads are saved to *Needs review* ("LLM unavailable") and CSV batches pause and resume. Current state is at `/api/health`.

## Run locally

```bash
cp .env.example .env.local      # Neon URLs, GROQ_API_KEY, GEMINI_API_KEY
npm install && npm run db:migrate && npm run dev
npm test                        # unit tests
npm run test:db                 # integration tests (uses .env.local's database)
npm run adversarial -- --target local   # 67 adversarial cases → docs/adversarial-report.md
```
