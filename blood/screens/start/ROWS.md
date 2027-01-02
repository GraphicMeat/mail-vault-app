# Rows of screens/start

done = works through the daemon's calls; part = drawn and working with gaps named; no = not built.
"Shell" means a question in `State.shell`: the screen asks and understands the answer (tested), but nobody carries it out.

| Row | State | Missing, and why |
|---|---|---|
| Onboarding: tour (splash, storage, account steps), skip, resume card, welcome without accounts | part | All steps, cards and ways. A folder is shown by the system. Moving, adopting and resetting the vault and choosing the backup folder still go out as `State.take_shell()`, which nobody carries out: they say "Unavailable". The logo is not seen on Linux. |
| Add account: providers, password, app password, autodiscovery, test, errors, discard alert | part | No eye to show the password, no hint in its empty field: the field is the system's own. |
| Add account: OAuth (Google, Microsoft, Yahoo), alias question | part | Complete against made-up answers; no real sign-in was made. |
| Signing in again with the provider | part | `Say.SignInAgain` (again.blood): the link, the exchange and the tokens with the name of the app that gave them, against made-up answers only. |
| Add account: JMAP | part | The form, the question about the host and the request are there; no test checks the request's body. |
| Change server (ChangeServerModal) | part | Suggestion, test, folder counts, upload and its progress. Never run against a real server or a real upload. |
| Keychain: startup screen, unlock card | part | On a Mac every third press beside the card tries again: the Mac part is not seen running yet, and the card doesn't shake. While no window is open the daemon posts its own notice. |
| KeychainToast | done | The program tells it what each read of the sign-ins came to. Not with `--read-only`: who only reads never asks the keychain. Never seen with a real keychain. |
| Portable unlock | done | |
| Portable drive removed banner | done | |
| Offline banner | done | Asks the daemon's heartbeat every 30 seconds. |
| ConnectionAlert | no | Only the phone fills it (`preview/workspace.js`); the desktop never shows it. |
| Graph banner | done | |
| Premium gates: change server, share unlock, backup upsell | part | Automatic backups are offered once after the first backup a person started, the sharing once a week after any, as today; not while only reading, as it couldn't be noted. Today's offer may open over another dialog, this one is then left out until the next backup. GitHub's star needs the shell. SubscriptionGate is for the store builds. |
| Billing page | part | All states are drawn. Sign-in code, its check, removing a device, prices, checkout and portal are calls to the website: without one the page says the website can't be reached, and links to it. |
| Bug report | part | The letter has the versions, the provider and the end of the daemon's log with every address masked. The log (200 lines) stands in the letter, today 500 lines are attached. There is no log of this window. "Once in five minutes" counts only what today's app noted: nobody notes that this letter was sent. The maker's picture is not seen on Linux. |
| Update dialog | done in MailVault's app | Looked for once a day and from Settings (`app.release_offer`); "Update now" hands over to today's interface, which has the updater. The stages of loading have no caller here. In an app of its own nothing offers one: the button opens the page with the versions. `--open update` with made-up mail shows the box. |
| Update install failed | part | Drawn; nothing opens it, and Restart needs the shell. |
| Celebration | part | No flying envelopes: no movement is built here. The picture is not seen on Linux. |
