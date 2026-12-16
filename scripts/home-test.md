# MailVault sitewide comparison

The server phase ends December 22, 2026 at 18:52 UTC. Caddy calls the API
for HTML only when b/site-test.json is present. The API selects the file
from the generated allowlist and returns private, non-cacheable HTML.

New assignments draw from shuffled blocks of four, two per arm. The secure
HTTP-only __Host-mv-site-v3 cookie stores only a or b until the deadline.
Earlier localStorage assignments are invisible to the server, so this phase
assigns returning browsers once more. Both previous phases remain separate.
The dashboard shows anonymous server allocation totals separately from
Meatlytics sessions. Cookie deletion, repeat visits, opt-outs and blocked
scripts can affect the latter. No rebalancing uses conversion outcomes.

Inspect /?mv-preview=a or /?mv-preview=b without entering the experiment.
Billing returns never create assignments. Bots and prefetches are excluded.

Sign in to [Meatlytics](https://mailvaultapp.com/_analytics) and open the
[private comparison](https://mailvaultapp.com/_analytics/home-test). Compare
installer requests per exposed session and distinct paid web subscriptions per
exposed session. Also inspect the checkout and activation columns. The report
deduplicates requests per session and positive Stripe invoices per subscription.
It counts trials as activations. Revisit after the trial period for delayed
payments. No download completion, app-store purchase, cross-device attribution,
or net revenue is inferred. Blocked tracking may reduce denominators.
A difference in percentage points alone does not establish a winner.

Use the tags site-coast-v3-a and site-coast-v3-b for individual Meatlytics
funnels. Compare experiment_view → installer_request or experiment_view →
web_checkout_start. checkout_return is diagnostic only. Direct /b/ after
the cutoff still works without assignment.

The existing GitHub Actions switch MAILVAULT_HOME_TEST=coast-v1 enables preparation in
Deploy Website. Remove the variable and redeploy main to stop early. To run a
new experiment use new tags and dates. Never reuse this comparison's tags.

For local review run npm run build:demo, npm run build:search-index and
npm run build:coast. Serve website/ with python3 scripts/preview-website.py
--directory website. Only run prepare-home-test.mjs in a disposable build copy.
