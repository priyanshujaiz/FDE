# DECISIONS

**Architecture.** Next.js 16 (TypeScript) on Vercel + Neon Postgres. One pipeline, `processLead()`, behind all three channels (dashboard, CSV, `POST /api/ingest`): normalize + dedup → LLM extraction (Groq `gpt-oss-120b`, Gemini fallback) checked by Zod and code → live DNS/MX + website checks behind an SSRF guard → deterministic router → per-step audit trail → outbound webhook (saved before it's sent). Postgres holds leads, events, the CSV queue, rate limits and the shared LLM budget. No login (PS §3).

**D1. Batch concurrency and rate limits.**
- **Queue and drivers:** CSV rows go into a Postgres queue with one driver per batch: `after()`, or an open batch drawer that takes over through a 60 s lease.
- **Claiming:** atomic (`MATERIALIZED` CTE + `SKIP LOCKED`), 120 s row leases, 3 in flight.
- **One budget for all channels:** every LLM call reserves budget in one shared Postgres ledger (RPM/TPM/RPD). Groq's limits, 8k TPM and 1k RPD, were read from its response headers.
- **Partial failures:** temporary failures back off 10/30/90 s, then the row is `failed`, with **Retry failed rows**. Invalid rows show their reason and are never processed.
- **Measured:** 50 rows in 484 s, peak 3 in flight. Trade-off: about 6 leads/min on free tiers.

**D2. Deduplication.**
- **Key:** SHA-256 of normalized text (case, whitespace, zero-width characters and `fwd:`/`re:` ignored) with a `UNIQUE` constraint.
- **Responses:** a duplicate returns the existing lead (`200`, `duplicate: true`, no LLM call); one still processing returns `202`.
- **Failed leads** are re-run on the same ID, claimed by one conditional `UPDATE` with a lease token.
- **Measured:** 20 identical concurrent submissions → 1 lead. Trade-off: a reworded resubmission counts as a new lead.

**D3. LLM reliability.**
- **Saved first:** the lead is stored before any LLM call.
- **Retries:** invalid output gets one repair retry with the Zod errors. A timeout, 429 or 5xx switches to Gemini once (8 s per call, 24 s total). Otherwise the lead goes to `NEEDS_REVIEW` "LLM unavailable": retryable, never lost.
- **Anti-hallucination:** code nulls any email, domain, name or budget that isn't in the text.
- **Routing:** only the deterministic router sets the status, and it rejects only confident spam.

**D4. Security and input hardening.**
- **Secrets:** server-only; none in the browser bundle or the git history.
- **Input:** strict JSON (415/413/field-level 400); NUL bytes and broken Unicode cleaned. Per-IP rate limits in Postgres, trusting the IP only from Vercel.
- **SSRF:** ports 80/443 only; *every* resolved IP validated inside the socket connect (no DNS-rebinding window); redirects re-validated. Webhooks are https-only and never follow redirects.
- **Browser:** CSP and security headers, `403` for cross-site requests to state-changing endpoints, formula-safe CSV export.
- **Not solved:** anyone with the dashboard can change the webhook URL (audited and rate-limited, but not authorized).

**A real bug.** The 50-row production load test stalled at 24/50. Gemini's free tier is **20 requests/day** (from its `QuotaFailure`), and its 429 said to retry in about 20 h. Extraction scheduled rows by the *longest* retry hint across providers, so rows sat parked even though Groq recovered every minute. Fix: retry at the earliest provider recovery, and put a provider on a shared cooldown when its 429 asks for more than 2 minutes. Re-run: 50/50. *Also found:* the PS's own FreightPulse sample redirects to a parked, for-sale domain, so it honestly lands in `NEEDS_REVIEW`.

**With two more weeks.**
1. Auth and roles: a real reviewer identity, protected settings.
2. A durable job runner (QStash/cron) instead of the `after()` + browser driver.
3. HMAC-signed webhooks.
4. Paid or pooled LLM quota.
5. A labelled evaluation set in CI, measuring extraction and routing accuracy.
6. Optimistic locking for reviewer edits.
7. A nonce-based CSP and Redis sliding-window limits.
8. Tracing and alerts.

Details: [docs/design-notes.md](docs/design-notes.md) · Tests: [docs/adversarial-report.md](docs/adversarial-report.md) (66/67 on production).
