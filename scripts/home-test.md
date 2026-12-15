# MailVault English homepage comparison

The production window runs from 15 December 2026 at 18:52 UTC through 22 December
at 18:52 UTC (exclusive). The fixed cutoff in website/api/home-test.js prevents
redeployments from extending enrollment. Eligible English homepage visits split
50/50 and keep their assignment in the same browser. The original homepage
resumes automatically at the cutoff. Direct /b/ previews do not enroll.
Non-English preferences, opt-outs, unavailable storage, bots and unsupported
deep links bypass enrollment. Attribution on other pages times out after 30
minutes of inactivity. Checkout tags expire at the cutoff.

Sign in to [Meatlytics](https://mailvaultapp.com/_analytics) and open the
[private comparison](https://mailvaultapp.com/_analytics/home-test). Compare
installer requests per exposed session and distinct paid web subscriptions per
exposed session. Also inspect the checkout and activation columns. The report
deduplicates requests per session and positive Stripe invoices per subscription.
It counts trials as activations. Revisit after the trial period for delayed
payments. No download completion, app-store purchase, cross-device attribution,
or net revenue is inferred. Blocked tracking may reduce denominators.
A difference in percentage points alone does not establish a winner.

Use the tags home-coast-v1-a and home-coast-v1-b for individual Meatlytics
funnels. Compare experiment_view → installer_request or experiment_view →
web_checkout_start. checkout_return is diagnostic only. Direct /b/ after
the cutoff still works without assignment.

The GitHub Actions variable MAILVAULT_HOME_TEST=coast-v1 enables preparation in
Deploy Website. Remove the variable and redeploy main to stop early. To run a
new experiment use new tags and dates. Never reuse this comparison's tags.

For local review run npm run build:demo, npm run build:search-index and
npm run build:coast. Serve website/ with python3 scripts/preview-website.py
--directory website. Only run prepare-home-test.mjs in a disposable build copy.
