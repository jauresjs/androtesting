# AndroTesting

Run automated UI tests on real Android phones.

A **Node server** stores developers' apps and queues their tests; an **Android host app** on a real
phone picks a test up and runs it; a **CLI** drives a run from a laptop or a build server and ends
with a clear pass or fail.

## Layout

| Path | What it is |
| --- | --- |
| `server/` | Queue, API and web page — Node ≥ 22.13, no dependencies. See [server/README.md](server/README.md) |
| `app/` | Android host app (`com.androtesting.host`, Kotlin) that runs the tests on the phone |
| `cli/` | `androtesting` command-line tool — Node ≥ 20. See [cli/README.md](cli/README.md) |
| `sample/` | Sample app and example scripts: `pass`, `fail`, `crash`, `slow`, `bad`, `lock-last` |
| `tools/` | `run-test.ps1` helper for Windows |

## Quick start

```powershell
cd server
npm start                                   # http://127.0.0.1:8080
npm run admin -- add-developer Ada          # prints an API key, once
```

Connect a phone with ADB — a debug build of the host app looks for the server on the phone's own
port 8080 — then run a test:

```powershell
$env:ANDROTESTING_KEY = "<a key from the API keys page>"
node cli\androtesting.mjs run --app app-debug.apk --script sample\scripts\pass.txt --junit results.xml
```

| Exit code | Meaning |
| --- | --- |
| 0 | Passed |
| 1 | Failed: a step failed or the app crashed |
| 2 | Did not run to the end: no free phone in time, cancelled, or a problem on our side — retry |
| 3 | Wrong command, file, script or key — retrying will not help |

Useful admin commands:

```powershell
npm run admin -- developers          # accounts, and which wait for approval
npm run admin -- approve a@b.com     # lets a new account upload apps and run tests
npm run admin -- hosts               # phone owners, and which wait for approval
npm run admin -- usage 2026-12       # testing time per developer (to bill) and per phone (to pay)
```

## Tests

```powershell
cd server && npm test
cd cli && npm test
```

## Note

The server speaks plain HTTP and is meant for a local network. Before exposing it, put HTTPS in
front of it and set `HTTPS=1` so the session cookie is only ever sent encrypted.
