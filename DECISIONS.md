# DECISIONS

## Real-world edge case: the PS's own FreightPulse sample routes to NEEDS_REVIEW

PS Sample 1 ("Messy, Legitimate") gives `neha@freightpulse.com` and `freightpulse.com`. The text reads like a strong sales lead (SALES, HIGH urgency, confidence 0.95). Live enrichment shows something different (checked 2026-12-01):

- **DNS:** `freightpulse.com` has **no MX record**, only an A record. Nobody can receive mail at `neha@freightpulse.com`, so `domain_valid: false`.
- **Website:** `https://freightpulse.com/` returns a **302 to `www.hugedomains.com/domain_profile.cfm?d=freightpulse.com`**, which answers 403. The domain is **parked and for sale**.

At first we counted a 403 as "live" (a real server that blocks bots). That turned the HugeDomains block page into `website_live: true`, and the lead would have been **AUTO_QUALIFIED on the strength of a for-sale page**. The fix:

- The final response must come from the company's own domain or its `www` twin. Anything else is `website_live: false` with `redirected_off_domain`. The status code, title and final URL are still recorded for the audit trace.
- A clear parking or for-sale title (for example "This domain is for sale", "Sedo") is also `website_live: false`.

The sample therefore routes to **NEEDS_REVIEW**, which is the honest result of the evidence. We did not special-case it to make the demo look good.

The trade-off: a real company that moved to a new domain (`acme.io` → `acme.com`) also fails this check. Because a failed check means **NEEDS_REVIEW, never REJECTED**, a human gets to make that call.
