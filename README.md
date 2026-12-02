# Lead Intake & Triage Pipeline

Live app: **https://fde-eta-one.vercel.app** (open, no login)

Messy inbound leads go through LLM extraction, Zod validation, live DNS/MX and website checks, and a deterministic router. Each lead ends as `AUTO_QUALIFIED`, `NEEDS_REVIEW` or `REJECTED`, and every step is recorded in an audit trail. Design decisions and trade-offs are in [DECISIONS.md](DECISIONS.md).

## Try the API

```bash
curl -i -X POST https://fde-eta-one.vercel.app/api/ingest \
  -H "Content-Type: application/json" \
  -d '{
    "source": "email",
    "raw_text": "Hey team, I am Rohan from Acme Logistics (rohan@acmelogistics.io). Looking to automate our invoice processing ASAP. Budget around $8k, need something live next month."
  }'
```

`source` must be one of `email`, `form`, `dm`, `transcript`. `external_id` (a string) is optional.

| Code | Meaning |
|---|---|
| `201` | New lead processed. The body has the PS response shape plus `"duplicate": false`. |
| `200` | The same lead was submitted before (the dedup check ignores case, whitespace and `fwd:`/`re:`). Returns the stored result with `"duplicate": true`, without another LLM call. A lead whose earlier run failed is re-processed, and the response adds `"retried": true`. |
| `202` | The same lead is being processed right now. Re-send the same request after `Retry-After` seconds. |
| `400` | Invalid JSON, or `raw_text` missing, empty or not a string, or a bad `source`. The body is `{ "error", "code", "field" }`. |
| `413` / `415` | Body over 20 KB or `raw_text` over 5,000 characters / content type isn't `application/json`. |
| `429` | More than 10 requests per minute from your IP. See `Retry-After`. |
| `503` | A technical failure inside the pipeline. The lead is saved; send the same request again to resume it. |

## Run locally

```bash
cp .env.example .env.local   # Neon URLs, GROQ_API_KEY, GEMINI_API_KEY
npm install
npm run db:migrate
npm run dev

npm test             # unit tests
npm run test:db      # integration tests against the database in .env.local
```
