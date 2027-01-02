# Rows of docs/C-settings-rest.md, sections 1 and 2

| Row | State | Missing, and why |
|---|---|---|
| Settings window | part | Its own detached window (another session builds it). The unsaved-changes guard: no page of this screen holds a draft (a signature is stored when it closes), and no `Say` lets another screen's page ask for it. Box shadow (Blood has none). Built: bubble with its grip, narrow layout with the page list, peek, today's sheet of shortcuts. |
| Settings search | done | |
| Regular / Advanced | done | |
| Shared controls | done | Lists open through the shared `layers`. |
| Appearance | part | The font picker is whole as far as choosing, downloading and removing go, and the program draws in the chosen one at once: the app's own families and those of the computer. A downloaded one ("google:", "nerd:") is stored, but the app keeps its own font (README, "Wanted from the base"). The lists show names in the app's own face, so "Preview" is left out. The custom palette has its editor, and the program colors by it at once. A color's well shows it and is typed beside, the system's color picker doesn't open. The app icon is stored, and the program sets it. |
| Quick actions editor | done | |
| Behaviour | part | The switch for daily tips and the choice of a second window to write in are not shown: Blood has neither. Default mail app and login item ask the system through the desk; what a Mac answers was not seen. |
| Fields | done | |
| Notifications | part | The list of decisions is filled by the program: each notice of new mail and each due reminder, with the daemon's reason. While only reading just those the daemon tells everybody. A message has no sound of its own yet, so neither the sound nor "Preview sound" is shown, and a press on it opens no mail. |
| Shortcuts | done | |
| Language | done | |
| Accounts | part | A password that was turned down is asked for on the tab Connection. Signing in again with the provider starts from its head and from Connection (`Say.SignInAgain`); choosing another Google app there, or Graph instead of IMAP, is not built. No real sign-in was made. Built: the signature's editor with its bar, links, pictures, faces (downloaded ones and "More fonts…" too) and markup; smaller chosen pictures; Gravatar; the list's width; private mode. |
| Groups | done | |
| Devices | no | Not listed, and search does not find it. Its dialogs (QR code, transfer file) aren't built: they need the secrets of all accounts, which this screen may not hold, and the phone is out of the plan. |
| Security | done | The pictures of the examples are read from `assets/pictures/safety`; until they are there a plain box stands in their place. |
| Tracking | done | |
| Encryption | done | |
| Network activity | part | Countries have their names. The count of remote images is the reader's, since the program started. |
| Daemon | done | "Always on" goes through the system's login items; what a Mac answers was not seen. |
| Logs | part | Reads the daemon's own log files; Clear empties them after a yes. The window's own log isn't told. |
| Help | done | The daily lessons are left out by the plan. |
| Templates, Migration, Views, Auto tags, AI, Unsubscribe, Cleanup, Storage, Data usage, Backup, Time Capsule, Portable, Billing | other screens | Their place in the window, through `hole(.Page { id })`. |
