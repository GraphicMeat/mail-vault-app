# client

Talks to MailVault's daemon: every call and every event, off the window's thread. Uses `std` only.

- `open(home, Options { read_only })`, `c.work()` on a thread of its own, `c.close()`, `release(move c)`.
- `c.call(Method.X, params)` returns a ticket at once. `c.news()` gives the answers and events that came. `c.ask` waits, for a worker of the program's own. `c.cancel(ticket)` forgets a call; its late answer is dropped.
- `c.bell()` is a file handle that becomes readable when there is news. The window loop sleeps on it.
- Every call gets one answer: the result as JSON text, or a `CallError` (`Refused` with the daemon's code and message, `Outdated`, `Unavailable`, `Lost`, `TimedOut`, `NotAllowed`, `Unreadable`). `key()` is the text key today's app shows.
- `Method.*` and `Topic.*` are written by `names.py` from the daemon's two lists: 484 methods, 56 events. A wrong name doesn't compile. After a change there: `python3 names.py <mail-vault-app>`, then the counts in `client_tests.blood`.
- `calls.blood` has typed params and replies for the 17 calls the main view uses. To add one, write two structs and a `Typed` line.

```blood
let c = client.open(home, client.Options { read_only: true })?
scope {
    let worker = fork { c.work() }
    let ticket = c.call_typed(client.LIST_ACCOUNTS, client.Nothing {})
    // in the window's update: r.sh.fd(c.bell(), .News), and when .News comes
    for a in c.news().answers { if a.ticket == ticket { show(client.LIST_ACCOUNTS.read(a)?) } }
    c.close()
    worker.join_ok()
}
client.release(move c)
```

## On the wire
The daemon answers one line of a connection before it reads the next, so many calls on one connection would wait for each other. Each call has a connection to itself while it is out; the connection is used again after (64 calls out at most, more wait their turn; 4 kept idle). Events have one more.

After `Connected`, read everything on screen again. It comes the first time too, as `daemon-reconnected` does today.

## read_only
Only the 18 methods in `READS` (`names.py`, with reasons) go out; anything else is `NotAllowed` and nothing is sent. Two calls of today's main view are not on the list:
- `vault_uid_sets` can start the pass that renames files of old imports.
- `maildir_read_light` keeps decrypted copies. `READ_LETTERS` gives the same letters and keeps nothing.

It looks at the method, not the params: `render.open` with `allow_remote: true` still fetches pictures from the sender, and an untyped `gpu` param changes how the daemon draws. `views.*` may refresh the daemon's own cache of view answers, and adds the starter views to a vault that has none.

## Different from today
- Connections are kept and used again; today every call signs in anew.
- A call is sent once. If any of it went out before the connection broke, it ends as `Lost`; today a failed write is tried again.
- The sandbox container's folder is tried when the home folder has no daemon.
- `Lost` and `TimedOut` are told apart; the text key is the one of today.
- The client doesn't start or restart the daemon. The program does, asking `check_build` after `Connected`.

## Not there
- What the shell tells the daemon about itself: `backupOwner` and surface on `channel.open`, `render.window_gone`, `net.report`, `sync.owner`.
- Windows pipes and portable mode.

## Measured
Linux, 4 shared cores, sample built with `--release`, 2027-01-01. Real daemon, debug build, empty home: a small call 0.11 ms in the middle and 0.55 ms for the slowest 1%, 7,300 to 8,100 calls a second. 5 MB through `settings.get`: 335 to 365 ms with the program's start, of which the debug daemon takes 260 to 300. From `fake.py`, 5 MB takes 18 to 25 ms, as long as a bare Python reader of the same answer; small calls there run at 17,000 to 20,000 a second.

Sample: `samples/client`, with `fake.py` as a daemon to try it on.

## Not checked
- Anything on a Mac: kqueue, the container path, and `bell` in a real window's loop.
- A release build of the daemon.
- A real vault with mail in it. The typed calls were tried on made-up JSON only.
