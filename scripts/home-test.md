# MailVault sitewide comparison

The sitewide phase runs from 16 December 2026 at 06:43:30 UTC through 22 December
at 18:52 UTC (exclusive). The fixed cutoff in website/api/home-test.js prevents
redeployments from extending enrollment. Each eligible browser is assigned
50/50 on its first page in any of the nine languages. Earlier homepage
assignments are retained. The demo uses the same assignment. Direct B links
follow the assigned arm. Use /b/?mv-preview=1 or /?mv-preview=1 to inspect a
single page without entering the experiment.

Each eligible page records experiment_view. The report counts it once per
Meatlytics session. Billing returns only use an active assignment within 30
minutes of activity. Confirmation links, 404s, private token links, opt-outs,
unavailable storage and bots bypass enrollment. The previous homepage-only
results stay in a separate table. Later positive invoices for those subscriptions
still count toward the earlier comparison.

Sign in to [Meatlytics](https://mailvaultapp.com/_analytics) and open the
[private comparison](https://mailvaultapp.com/_analytics/home-test). Compare
installer requests per exposed session and distinct paid web subscriptions per
exposed session. Also inspect the checkout and activation columns. The report
deduplicates requests per session and positive Stripe invoices per subscription.
It counts trials as activations. Revisit after the trial period for delayed
payments. No download completion, app-store purchase, cross-device attribution,
or net revenue is inferred. Blocked tracking may reduce denominators.
A difference in percentage points alone does not establish a winner.

Use the tags site-coast-v2-a and site-coast-v2-b for individual Meatlytics
funnels. Compare experiment_view → installer_request or experiment_view →
web_checkout_start. checkout_return is diagnostic only. Direct /b/ after
the cutoff still works without assignment.

The existing GitHub Actions switch MAILVAULT_HOME_TEST=coast-v1 enables preparation in
Deploy Website. Remove the variable and redeploy main to stop early. To run a
new experiment use new tags and dates. Never reuse this comparison's tags.

For local review run npm run build:demo, npm run build:search-index and
npm run build:coast. Serve website/ with python3 scripts/preview-website.py
--directory website. Only run prepare-home-test.mjs in a disposable build copy.
