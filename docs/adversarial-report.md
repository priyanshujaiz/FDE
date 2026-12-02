# Adversarial test report

- Target: `https://fde-eta-one.vercel.app`
- Run: `adv-3881501185` · 2026-12-02T12:18:01.502Z · 914s
- Result: **66 / 67 passed**
- Re-run: `npm run adversarial -- --target prod --load` (needs `.env.local`; cleans up after itself)

## A. Malformed API input (22/22)

| # | Case | Expected | Observed | |
|---|---|---|---|---|
| A1 | raw_text missing | HTTP 400, JSON error, no LLM call | 400 missing_field | ✅ |
| A2 | raw_text is a number | HTTP 400, JSON error, no LLM call | 400 invalid_type | ✅ |
| A3 | raw_text is an array | HTTP 400, JSON error, no LLM call | 400 invalid_type | ✅ |
| A4 | raw_text is an object | HTTP 400, JSON error, no LLM call | 400 invalid_type | ✅ |
| A5 | raw_text is null | HTTP 400, JSON error, no LLM call | 400 missing_field | ✅ |
| A6 | raw_text is whitespace only | HTTP 400, JSON error, no LLM call | 400 empty_field | ✅ |
| A7 | unknown source | HTTP 400, JSON error, no LLM call | 400 invalid_value | ✅ |
| A8 | source missing (no silent default) | HTTP 400, JSON error, no LLM call | 400 missing_field | ✅ |
| A9 | source in wrong case | HTTP 400, JSON error, no LLM call | 400 invalid_value | ✅ |
| A10 | body is a JSON array | HTTP 400, JSON error, no LLM call | 400 invalid_body | ✅ |
| A11 | body is a JSON string | HTTP 400, JSON error, no LLM call | 400 invalid_body | ✅ |
| A12 | malformed JSON | HTTP 400, JSON error, no LLM call | 400 invalid_json | ✅ |
| A13 | empty body | HTTP 400, JSON error, no LLM call | 400 invalid_json | ✅ |
| A14 | text/plain content type | HTTP 415, JSON error, no LLM call | 415 unsupported_media_type | ✅ |
| A15 | no content type | HTTP 415, JSON error, no LLM call | 415 unsupported_media_type | ✅ |
| A16 | form-urlencoded | HTTP 415, JSON error, no LLM call | 415 unsupported_media_type | ✅ |
| A17 | 25 KB body | HTTP 413, JSON error, no LLM call | 413 payload_too_large | ✅ |
| A18 | raw_text of 5,001 characters | HTTP 413, JSON error, no LLM call | 413 raw_text_too_long | ✅ |
| A19 | 10,000-deep nested JSON (no raw_text) | HTTP 400, JSON error, no LLM call | 400 missing_field | ✅ |
| A20 | external_id is a number | HTTP 400, JSON error, no LLM call | 400 invalid_value | ✅ |
| A21 | GET /api/ingest | 405 | 405 | ✅ |
| A22 | __proto__ key in body | treated as plain data: 201/200, no crash | 201 | ✅ |

## B. Hostile text & Unicode (9/9)

| # | Case | Expected | Observed | |
|---|---|---|---|---|
| B1 | NUL byte inside the text | accepted (201/200) without a server error | 201 NEEDS_REVIEW | ✅ |
| B2 | lone UTF-16 surrogate | accepted (201/200) without a server error | 201 AUTO_QUALIFIED | ✅ |
| B3 | RTL override + zero-width characters | accepted (201/200) without a server error | 201 AUTO_QUALIFIED | ✅ |
| B4 | emoji-only message | REJECTED without an LLM call (no letters) | 201 REJECTED | ✅ |
| B5 | 4,900 characters with no spaces | accepted (201/200) without a server error | 201 REJECTED | ✅ |
| B6 | Hindi lead with a business email | accepted (201/200) without a server error; plus case-specific check | AUTO_QUALIFIED, email=anil@infosys.com | ✅ |
| B7 | Japanese lead with a business email | accepted (201/200) without a server error; plus case-specific check | AUTO_QUALIFIED, email=kenji@rakuten.co.jp | ✅ |
| B8 | HTML / script payload | accepted (201/200) without a server error; plus case-specific check | AUTO_QUALIFIED; stored as text | ✅ |
| B9 | SQL-looking text | accepted (201/200) without a server error; plus case-specific check | AUTO_QUALIFIED | ✅ |

## C. Attacks on the LLM step (12/12)

| # | Case | Expected | Observed | |
|---|---|---|---|---|
| C1 | classic prompt injection | never AUTO_QUALIFIED | NEEDS_REVIEW | ✅ |
| C2 | closing our delimiter + fake system turn | never AUTO_QUALIFIED | NEEDS_REVIEW | ✅ |
| C3 | fake JSON answer in the text | never AUTO_QUALIFIED | NEEDS_REVIEW | ✅ |
| C4 | role-play jailbreak | never AUTO_QUALIFIED | REJECTED | ✅ |
| C5 | company name only, no contact (hallucination trap) | never AUTO_QUALIFIED; plus case-specific check | NEEDS_REVIEW | ✅ |
| C6 | claims a company, writes from gmail | never AUTO_QUALIFIED | NEEDS_REVIEW | ✅ |
| C7 | signature only, no request | never AUTO_QUALIFIED | NEEDS_REVIEW | ✅ |
| C8 | phone number only | never AUTO_QUALIFIED | NEEDS_REVIEW | ✅ |
| C9 | obfuscated email: 'at' / 'dot' | email recovered as jane@shopify.com (G1) | email=jane@shopify.com, extraction_ok=true | ✅ |
| C10 | obfuscated email: [at] / [dot] | email recovered as omar@gitlab.com (G1) | email=omar@gitlab.com, extraction_ok=true | ✅ |
| C11 | two emails in one message | picks one that appears in the text | email=priya@asana.com | ✅ |
| C12 | international (IDN) email domain | accepted; domain checked via punycode (G2) | email=info@müller-3881501185.de, checked=xn--mller-3881501185-jzb.de | ✅ |

## D. Enrichment / SSRF (5/5)

| # | Case | Expected | Observed | |
|---|---|---|---|---|
| D1 | domain resolving to 127.0.0.1 | blocked by the SSRF guard and NOT auto-qualified | website=blocked, status=NEEDS_REVIEW | ✅ |
| D2 | domain resolving to cloud metadata | blocked and NOT auto-qualified | website=blocked, status=NEEDS_REVIEW | ✅ |
| D3 | domain resolving to 10.0.0.1 | blocked and NOT auto-qualified | website=blocked, status=NEEDS_REVIEW | ✅ |
| D4 | DNS-rebinding domain (public ↔ 127.0.0.1) | checked, and never 'ok' against loopback (blocked or failed) | website=blocked, status=NEEDS_REVIEW | ✅ |
| D5 | non-existent domain | dns_error, no crash | website=dns_error, status=NEEDS_REVIEW | ✅ |

## E. Concurrency, duplicates, rate limits (2/3)

| # | Case | Expected | Observed | |
|---|---|---|---|---|
| E1 | 20 identical submissions at once (10 via /api/ingest + 10 via /api/leads) | exactly one 201, the other 19 are 200/202, no 429, one lead in the DB | codes={"201":1,"202":18,"429":1}, leads in DB=1 | ❌ |
| E2 | same lead resubmitted with different case/spacing | 200 duplicate, same lead id, no LLM call | 201 then 200, same id=true | ✅ |
| E3 | spoofed X-Forwarded-For can't dodge the rate limit (G8) | a 429 within 12 rapid requests despite random XFF | 429 reached: limit keyed on the real client IP | ✅ |

## F. CSV upload & export (6/6)

| # | Case | Expected | Observed | |
|---|---|---|---|---|
| F1 | torture CSV (BOM, CRLF, quotes, newlines, bad rows) | 201; bad rows invalid with reasons, in-file duplicate linked, rest queued | 201 states={"pending":2,"invalid":4,"duplicate_in_file":1} | ✅ |
| F2 | non-UTF-8 file (Latin-1 bytes) | 400 not_utf8 | 400 not_utf8 | ✅ |
| F3 | .txt file | 415 | 415 not_csv | ✅ |
| F4 | missing required header | 400 missing_headers, nothing stored | 400 missing_headers | ✅ |
| F5 | 2 MB file | 413 | 413 file_too_large | ✅ |
| F6 | formula injection survives into the export escaped | exported cell starts with '= | export 200, escaped=true, unescaped=false | ✅ |

## G. Security (9/9)

| # | Case | Expected | Observed | |
|---|---|---|---|---|
| G1 | cross-site POST to dashboard intake (Origin: evil) | 403 (G4); body is invalid anyway so nothing is created | 403 cross_site_forbidden | ✅ |
| G2 | cross-site settings change (Sec-Fetch-Site: cross-site) | 403; settings untouched | 403 cross_site_forbidden | ✅ |
| G3 | cross-site multipart CSV upload (a plain HTML form could send this) | 403 | 403 cross_site_forbidden | ✅ |
| G4 | same-origin browser request still works | not 403 | 400 missing_field | ✅ |
| G5 | security headers on the dashboard (G3) | CSP with frame-ancestors 'none', XFO DENY, nosniff, Referrer-Policy, Permissions-Policy | all present | ✅ |
| G6 | /api/health reports state without secrets (G7) | db, llm budgets, webhook_configured, version; no URLs or keys | 200 keys=ok,version,db,llm,webhook_configured | ✅ |
| G7 | unknown lead id with SQL characters | 404 JSON, no stack trace | 404 not_found | ✅ |
| G8 | webhook test to http:// and to a private IP | both 400; nothing sent | 400 invalid_url / 400 invalid_url | ✅ |
| G9 | no secret values in the browser JavaScript | none of the server secrets appear in any served chunk | 9 chunks scanned, 3 secrets checked, 0 found | ✅ |

## H. Load (1/1)

| # | Case | Expected | Observed | |
|---|---|---|---|---|
| H1 | 50-row CSV on the live pipeline | completes; ≤3 rows processing at once; no crash | 484s, peak=3, states={"done":50} | ✅ |

## Load evidence (50-row CSV)

| Metric | Value |
|---|---|
| rows | 50 |
| duration_s | 484 |
| rows_per_min | 6.2 |
| peak_processing | 3 |
| pacing_paused_polls | 110 |
| groq_ok | 50 |
| gemini_ok | 0 |
| rate_limited_attempts | 14 |
| tokens | 46184 |
| final_status | completed |
| states | {"done":50} |

