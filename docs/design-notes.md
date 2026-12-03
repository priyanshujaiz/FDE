# Design notes (long form)

The full engineering record behind [DECISIONS.md](../DECISIONS.md): every decision, trade-off, measured result and bug, written as the system was built. The adversarial test results are in [adversarial-report.md](adversarial-report.md).


## Triage routing (deterministic, `lib/pipeline/route.ts`)

The LLM only extracts fields. A pure function decides the status: the same inputs always give the same result. Rules run in this order:

1. **Rejection rules come before qualification,** so a SPAM or UNKNOWN lead can never fall through to AUTO_QUALIFIED.
2. **Rejection is deliberately conservative.** Wrongly rejecting a real lead costs more than a reviewer's minute.
   - A message with no letters at all (`/\p{L}/u`, which covers every script) is REJECTED without calling the LLM.
   - SPAM is rejected only at confidence ≥ 0.60. Below that it goes to review. Our live prompt-injection sample came back SPAM at 0.30 and went to review.
   - UNKNOWN intent is rejected only when there is no email. An unclear message from someone who left an email goes to review.
   - There is no home-made gibberish detector.
3. **Business identity is required for AUTO_QUALIFIED** (along with SALES/PARTNERSHIP intent, confidence ≥ 0.75 and an email). We split the MX lookup into three outcomes:
   - **VALID** (MX exists): proves the domain.
   - **INVALID** (NXDOMAIN, no MX, or a null MX that refuses all mail): disproves it.
   - **UNKNOWN** (timeout or resolver error): we couldn't tell.

   Only VALID qualifies on its own. A live website can stand in for the email check **only when the DNS result is UNKNOWN**, and only when the site is on **the same domain as the sender's business email**. Two holes this closes:
   - A domain whose DNS says it refuses email can't qualify just because a web page loads.
   - `aarav@gmail.com` writing "we're northstar.ai" can't borrow Northstar's website. A free email address always goes to review, despite the PS table's "email OR website" wording.
4. **NEEDS_REVIEW lists every failed check, not just the first one.** For example: "Email domain has no MX records (freightpulse.com); Website not verified: redirected off-domain". The structured pass/fail checks are stored separately (`routing_checks`) for the API and the audit log.

## Real-world edge case: the PS's own FreightPulse sample routes to NEEDS_REVIEW

PS Sample 1 ("Messy, Legitimate") gives `neha@freightpulse.com` and `freightpulse.com`. The text reads like a strong sales lead (SALES, HIGH urgency, confidence 0.95). Live enrichment shows something different (checked 2026-12-01):

- **DNS:** `freightpulse.com` has **no MX record**, only an A record. Nobody can receive mail at `neha@freightpulse.com`, so `domain_valid: false`.
- **Website:** `https://freightpulse.com/` returns a **302 to `www.hugedomains.com/domain_profile.cfm?d=freightpulse.com`**, which answers 403. The domain is **parked and for sale**.

At first we counted a 403 as "live" (a real server that blocks bots). That turned the HugeDomains block page into `website_live: true`, and the lead would have been **AUTO_QUALIFIED on the strength of a for-sale page**. The fix:

- The final response must come from the company's own domain or its `www` twin. Anything else is `website_live: false` with `redirected_off_domain`. The status code, title and final URL are still recorded for the audit trace.
- A clear parking or for-sale title (for example "This domain is for sale", "Sedo") is also `website_live: false`.

The sample therefore routes to **NEEDS_REVIEW**, which is the honest result of the evidence. We did not special-case it to make the demo look good.

The trade-off: a real company that moved to a new domain (`acme.io` → `acme.com`) also fails this check. Because a failed check means **NEEDS_REVIEW, never REJECTED**, a human gets to make that call.

## Saving progress, retries and leases (`lib/pipeline/process.ts`, `lib/db/leads.ts`)

- **Business status and pipeline progress are separate fields.**
  - `status` is the business outcome: NEEDS_REVIEW means "a human should look". FAILED means "our system broke".
  - `stage` (`received → extracted → enriched → completed`, or `failed` plus `failed_stage`) records technical progress.

  An LLM outage gives `status = NEEDS_REVIEW` with `stage = failed`. The lead isn't lost, and it stays retryable.
- **Progress is saved after every stage.** If enrichment crashes, the extraction (and the LLM quota it cost) is already in the DB.
- **Retries are decided by `stage = failed`, not by `extraction_ok`.** An enrichment crash leaves `extraction_ok = true` but must still be retried. A retry keeps the **same lead ID and the full audit history**, and reuses whatever was already saved. That means no second LLM call when only enrichment failed. Leads already APPROVED or REJECTED are never re-run.
- **One request wins any race.** Taking a lead for processing is one conditional `UPDATE`, so Postgres's row lock guarantees a single winner. An integration test fires 5 resubmits in parallel and gets 1 `process` and 4 `in_progress`.
- **Crashes recover on their own.** If a function dies mid-run, its 90 s lease goes stale and the next submission takes the lead over.
- **A slow run can't overwrite a newer one.** Every write is conditional on a per-run `lease_token`, so a run that has lost its lease writes nothing. There's an integration test for this.

## Audit events

An event's `status` says whether the **operation completed**, not whether the answer was good:

- NXDOMAIN, no MX, HTTP 403/404 and off-domain redirects are all `ok`, with a `result` field giving the answer.
- Timeouts, SSRF blocks and connection or TLS failures are `error`.

The trail can therefore tell "this lead failed a check" apart from "our system had a problem". No credentials are ever written to events.

## Public API: `POST /api/ingest` (input hardening, D4)

- **Every check runs before the LLM, cheapest first.**
  1. Content type must be JSON, otherwise 415.
  2. The body is capped at 20 KB *while it streams in*, because `Content-Length` can be missing or false. Too large gives 413.
  3. Malformed JSON gives 400.
  4. `raw_text` that is missing, not a string, empty or only whitespace gives 400 with a `field`. Over 5,000 characters gives 413.
  5. `source` must be one of `email`, `form`, `dm`, `transcript`. A missing or unknown value is rejected, never defaulted, because a silent default would corrupt source attribution.
  6. Rate limit, then the pipeline.

  Invalid requests don't count against the rate limit, so testing bad payloads can't lock out good ones.
- **Rate limit: 10 requests per minute per IP, with a counter shared through Postgres.**
  - It's a single atomic upsert, so every serverless instance shares one budget. An in-memory `Map` would give each instance its own budget.
  - Twenty parallel requests against a limit of 5 let exactly 5 through. In production, 10 requests were accepted and the 11th got 429 with `Retry-After`.
  - IPs are stored hashed.
  - If the counter itself fails, requests are allowed through (fail open), so a DB hiccup doesn't take the API down.
  - Trade-off: a fixed window lets up to 2× the limit through around a minute boundary. Upstash Redis with a sliding window would be tighter, but it means another service and another secret.
- **Duplicates are answers, not errors.**
  - 201: new lead.
  - 200 with `duplicate: true`: an existing lead, returned with no LLM call. If its earlier run failed, it is re-processed and the response adds `retried: true`.
  - 202 with `Retry-After: 2`: the same lead is being processed right now. Three identical simultaneous requests in production gave one 201 and two 202s.
  - 503: a technical failure. The lead is saved, and sending the same request again resumes it.

## Bugs found and fixed (every one caught by a test or by running against live services)

- **`BlockList` mixes address families.** Node also checks IPv4 addresses against IPv6 rules, so the `::ffff:0:0/96` rule blocked every public IPv4. A unit test caught it. Fix: separate lists per family.
- **Vercel's `getaddrinfo` returns `EBUSY`, not `ENOTFOUND`, for a non-existent domain.** Production logged "request failed" where it should have said "host not found". Switching fully to c-ares fixed the error codes but made every hop 1–3 s slower on WSL. Final fix: the OS resolver first, and c-ares only to diagnose a failure. Every address is validated either way.
- **Cache hits reported fake durations.** A cached lookup repeated the original 73 ms, so the audit trail described a request that never happened. Cache hits now log 0 ms with `cached: true` and the original duration.
- **Others:**
  - A budget of `$50,000` matched the `000` inside `$12,000`.
  - Groq returned `gmail.com` as a company domain.
  - `gemini-2.5-flash` is no longer offered to new accounts, so the fallback would have failed silently.

## Human review (dashboard)

- **The server owns the action matrix.**
  - The API returns `actions` with every lead, and the UI only shows the buttons it's given.
  - Every endpoint checks the rules again: NEEDS_REVIEW allows edit, approve and reject; FAILED allows reject and retry; final states allow nothing.
  - Approve and reject are one conditional `UPDATE`. Two reviewers clicking together get one success and one `409` carrying the `current_status`.
- **Edits never overwrite the evidence.**
  - Corrections go to `extracted_edited`, so the LLM's output stays readable.
  - If the email or domain changed, enrichment re-runs live. The old evidence is copied into the `review` event.
  - The router re-runs, but only as a stored **recommendation**. An edit never changes the status or fires a webhook; only a human decision does.
  - Trade-off: edits are last-write-wins. Two reviewers editing the same lead at the same moment can overwrite each other's changes. Status changes are protected; field edits are not, and there is no version check.
- **Reviewer identity is not real.** With no login (PS §3), every review is recorded as `reviewer: "anonymous"`. The trail proves *what* changed and *when*, not *who* changed it. Adding auth is the first item for production.

## Bulk CSV (D1: concurrency, rate limits, partial failures)

- **The queue lives in Postgres, and nothing important is kept only in memory.**
  - Upload validates the file, stores every row in `batch_rows` (`pending`, `invalid` or `duplicate_in_file`) and returns at once.
  - Rows are worked by **one driver at a time**, using a lease on the batch with a 60 s expiry. The driver is either `after()`, which keeps working for about 240 s after the upload response, or the open batch drawer, which calls an idempotent `tick` endpoint.
  - `after()` is a convenience, **not** a durable queue. If it dies, its lease expires and the open drawer takes over. If nobody has the drawer open, the batch pauses and resumes the next time anyone opens it.
- **Rows are claimed atomically with a 120 s lease each.** All result writes are conditional on that lease, so a worker killed halfway through a row can't overwrite a later attempt. Its row is picked up again when the lease expires.
  - **Bug found in a live run:** `WHERE id IN (SELECT … LIMIT 3 FOR UPDATE SKIP LOCKED)` claimed **5** rows. Postgres can evaluate that subquery more than once, and with `SKIP LOCKED` each evaluation can return different rows. Claiming now uses a `MATERIALIZED` CTE, and the test checks the database's own count of processing rows.
- **One LLM budget for every channel.** The API, the dashboard and CSV rows all draw on one Groq account, so per-batch concurrency (3) isn't enough. Every LLM call first reserves budget in Postgres: one request plus estimated tokens, checked against RPM, TPM and the daily cap in a single statement. The reservation is then corrected with the provider's real usage.
  - Groq's limits were read from its `x-ratelimit-*` response headers: **8,000 TPM** and **1,000 RPD**. TPM is the real ceiling. At the measured ~850 tokens per extraction, that's about 9 calls a minute, not the nominal 30.
  - If Groq has no budget, the call goes to Gemini. If neither has budget, the batch records `paused_until` and waits instead of using up attempts. In the 18-row test file, Groq spent 6.8k tokens in one minute, the limiter held the next calls into the following minute, and there were zero 429s.
- **Rows that fail temporarily are retried, and nothing is lost.** Provider outages, rate limits and pipeline exceptions back off about 10 s, then 30 s, then 90 s (with jitter, and longer if the provider's `Retry-After` asks), for up to 3 attempts. After that the row is `failed`, its lead stays NEEDS_REVIEW with the reason, and "Retry failed rows" re-queues only those rows. Each row keeps a history of every attempt.
  - Output that is still invalid after the repair attempt is **not** retried, because waiting won't fix it.
  - A lead that another channel is processing at that moment waits about 5 s and doesn't use an attempt.
- **Limits:**
  - Per file: 1 MB, 100 rows, `raw_text` up to 5,000 characters.
  - Per IP: 5 uploads an hour.
  - Globally: **at most 2 batches processing**, enforced in a SERIALIZABLE transaction so two simultaneous uploads can't both take the last slot. A batch with no activity for 10 minutes stops counting toward the limit.
  - Trade-off: a very large burst of uploads waits behind those 2 slots instead of queueing indefinitely.
- **Rows that can't be trusted are never processed.**
  - Bad rows are marked `invalid` with the exact message the API would give, and the rest of the file continues.
  - A row whose columns are misaligned (usually an unquoted comma) also loses its `external_id`, because that cell can't be trusted either.
  - Identical text within the file is linked to its first occurrence. Text already in the database becomes `duplicate`, with no LLM call.
- **Batches are public.** With no login, anyone with the dashboard can see every batch and its rows, just as with leads.

## Outbound webhook

- **Outbox first.** When a lead becomes AUTO_QUALIFIED (from any channel) or is APPROVED, a `webhook_deliveries` row is written first. A unique `(lead_id, event)` index guarantees at most one delivery per lead and event, even under concurrency. Then `after()` POSTs it.
  - Transient failures (timeout, network, 408/429/5xx) are retried twice more, after about 5 s and 30 s. Then the delivery is `failed`, and **Retry webhook** sends one more attempt immediately.
  - `after()` is not a durable queue. A delivery left `pending` for 2+ minutes is shown as **stalled** and can be retried by hand.
  - With no scheduler on the free tier (Vercel Hobby cron runs once a day), there are no automatic retries hours later.
- **Delivery rules:**
  - Destination: **https only, port 443 only.** It goes through the same IP-pinned SSRF guard as enrichment.
  - **Redirects are never followed** (verified against a real 307).
  - Success means a 2xx within 5 s. For each attempt we store the status code, duration, URL and the first 500 characters of the response.
  - Every retry uses the **currently configured URL**, so fixing a wrong URL and retrying just works. Each attempt records which URL it used.
  - A delivery that succeeded is never sent again.
  - Leads that qualify while no URL is set get a `skipped` delivery that can be sent later by hand. There's no automatic backfill.
- **Message formats:**
  - **Generic receivers** get the PS lead object plus `event`, `delivery_id` and `occurred_at` (and review details for approvals). An `Idempotency-Key` header carries the delivery ID, the same on every retry.
  - **Slack and Discord** get readable messages. Lead text is escaped so a message can't create Slack links or trigger `<!channel>`, `@everyone` or other mentions.
  - **Not done: HMAC signing.** With no accounts there is nowhere safe to show a shared secret. Needed for production.
- **The biggest risk with no login:** anyone who can open the dashboard can change where lead data is sent. The mitigations are not authorization:
  - Webhooks stay **off until someone configures them**.
  - URLs are validated.
  - Every change goes into `settings_audit` (old and new URL, time, hashed IP).
  - At most **5 changes per hour per IP**.
  - A change only affects future deliveries.
  - The dialog says all this plainly.

  The "Send test event" button is limited to 10 an hour per IP, so it can't be used as an open HTTP relay.
- **Exports:**
  - **Lead export:** `/api/leads/export` uses the **same filter function** as the table, so it exports exactly the current view, across all pages (up to 5,000 rows). It uses the reviewer-corrected values with an `edited` flag, and `raw_text` is the last column.
  - **Batch export:** `/api/batches/:id/export` gives one CSV line per batch row.
  - **CSV safety:** standard quoting, a UTF-8 BOM, and any text cell starting with `= + - @`, tab or CR prefixed with `'`. A live lead whose message began with `=HYPERLINK(...)` was exported as `'=HYPERLINK(...`.

## Adversarial testing (Phase 9)

`npm run adversarial -- --target prod --load` is a committed 67-case suite covering:
- malformed API input
- hostile Unicode
- prompt injection and hallucination traps
- SSRF, including a live DNS-rebinding domain
- concurrency, CSV and export
- security headers, cross-site requests and secrets in the bundle
- a 50-row CSV load test

It writes [`adversarial-report.md`](adversarial-report.md). Every record it creates is registered in `test_runs`. Cleanup deletes only registered records that still carry the run's unique tag and were created during the run; anything else it refuses.

- **Results:**
  - Before fixes: 56/66 locally.
  - After fixes: 66/66 locally, and **66/67 on production** (2026-12-02).
  - The one production miss, E1: a single 429 that came, most likely, from the suite re-sending a request after a client-side network error. Re-run with retries disabled, it passed twice (`201:1, 202:19`, one lead).
- **Bugs it found, each fixed in its own commit:**
  1. A NUL byte in `raw_text` caused a **500**, because Postgres can't store it. Text is now cleaned at the shared validator.
  2. A lead whose domain **resolves to 127.0.0.1 or cloud metadata** was AUTO_QUALIFIED: nip.io's wildcard DNS gave it MX records. A website check blocked by the SSRF guard is now a review reason.
  3. **The 50-row load test stalled after 24 rows.** Gemini's free tier is **20 requests/day** (verified from its `QuotaFailure`), and its 429 asked us to retry in about 20 h. Extraction used the *longest* retry hint across providers, which parked rows for hours. Now the **earliest** recovery wins, and a provider whose 429 asks for more than 2 minutes goes on a shared **cooldown** so it isn't called every minute. After the fix: **50/50 rows in 484 s (6.2 rows/min)**, peak 3 rows processing at once, 14 rate-limited attempts that recovered, about 920 tokens per lead, all on Groq. Groq's 8k tokens/min is the throughput ceiling.
  4. The suite's own cleanup left **orphans**: leads created *by* a batch weren't owned. Cleanup now follows owned batches to their leads, with the same tag and time checks. The 56 orphans were removed only after explicit adoption (unique tag, `csv` channel, suite-generated `external_id`).
- **Hardening added:**
  - Obfuscated emails (`jane at acme dot com`, `[at]`/`[dot]`) are recovered from a de-obfuscated *copy* of the text.
  - International domains are validated and enriched via punycode.
  - CSP, `X-Frame-Options: DENY`, `nosniff`, Referrer-Policy and Permissions-Policy. A browser check found zero CSP violations, and an `<img onerror>`/`<script>` payload rendered as text.
  - `proxy.ts` returns **403** for cross-site browser requests (Sec-Fetch-Site/Origin) to state-changing APIs. CORS alone wouldn't stop a plain HTML form posting a CSV. `/api/ingest` stays server-to-server and relies on requiring `application/json`.
  - **Rate-limit IPs:** forwarding headers are trusted only on Vercel. In production, spoofed `X-Forwarded-For` values did not escape the limit.
  - `/api/health` reports DB latency, LLM budgets, cooldowns, webhook state and the commit, with no secrets. The dashboard shows a banner when the daily LLM budget is spent. `llm_usage` is pruned after 2 days.
  - Secret scan: 0 of 3 server secrets in 9 browser chunks. `npm audit` finds 0 vulnerabilities in the packages the deployed app runs on. The 4 moderate findings are in `drizzle-kit`'s dev-only tooling, and the proposed "fix" downgrades it.
- **Known limitations:**
  - The LLM is not perfectly deterministic even at temperature 0: an odd-looking domain was occasionally not extracted.
  - When Groq's per-minute budget is full and Gemini is on cooldown, synchronous API leads go to NEEDS_REVIEW as "LLM unavailable". They're saved and can be retried, but aren't extracted at that moment. CSV rows wait and retry instead.
  - The suite paces itself between LLM cases so it tests logic, not quota.

## With two more weeks

1. **Authentication and roles** (SSO). This gives real reviewer identity, protects webhook settings, and moves the audit log from "who knows" to "who did it".
2. **A durable job runner** (Upstash QStash or cron) for batch rows and webhook retries, replacing `after()` plus the browser-tab driver. That also makes automatic retries possible hours later.
3. **HMAC-signed webhooks**, with a per-destination secret shown once.
4. **A paid or pooled LLM quota.** Free tiers cap throughput at about 6 leads/min. Paid tiers raise that, more providers add fallback capacity, and a per-tenant budget stops one user starving another.
5. **An evaluation set:** a few hundred labelled leads to measure extraction accuracy and routing precision and recall per prompt or model change, run in CI.
6. **Optimistic concurrency** (a version column) for reviewer edits, which are last-write-wins today.
7. **A nonce-based CSP**, so `'unsafe-inline'` can go, and sliding-window rate limits in Redis.
8. **Streaming export** beyond 5,000 rows, and an export of the audit trail.
9. **Observability:** structured logs, traces per lead, and alerts on webhook failures, cooldowns and a stalled batch.
10. **Better enrichment:** SMTP/catch-all checks, parking detection from page content, and company data such as size and industry.
