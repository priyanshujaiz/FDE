# DECISIONS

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
