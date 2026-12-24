# Terms of Use (EULA) for the stores

The phone app has no paywall yet. When it sells Premium in the app, the paywall must link the Terms of Use:

    https://mailvaultapp.com/terms.html

and the Privacy Policy:

    https://mailvaultapp.com/privacy.html

- App Store Connect: leave the standard Apple Licensed Application EULA, and put the Terms of Use link in the App Description (every `store/apple/<locale>/description.txt` already ends with both links). If the owner prefers a custom EULA, paste the text of the terms page into App Information > License Agreement and keep the same URL here.
- Play Console: no EULA field. The links are in `full_description.txt`.
- Keep this file, the paywall constant and the listing links on the same URL. `store/__tests__/listings.test.js` checks the listing side.
