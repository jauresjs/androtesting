# AndroTesting server

Stores developers' apps, queues their tests and hands each one to a phone.
Needs Node 22.13 or newer and nothing else.

```powershell
npm test                              # check it
npm start                             # http://127.0.0.1:8080
npm run admin -- add-developer Ada    # prints an API key, once
npm run admin -- hosts                # phone owners, and which wait for approval (approve them on the website)
npm run admin -- usage 2026-12        # testing time per developer (to bill) and per phone (to pay)
npm run admin -- usage 2026-12 --csv  # the same in seconds, for a spreadsheet
npm run admin -- developers           # accounts, and which wait for approval
npm run admin -- approve a@b.com      # lets a new account upload apps and run tests
npm run admin -- reset-password a@b.com  # prints a temporary password (no email sending yet)
```

The website is at the same address. Sign in with an API key; the browser then keeps a session of its
own for 30 days, so the key itself is never stored in it.

Settings (environment): `HOST` (default `127.0.0.1`, this PC only), `PORT` (8080), `DATA_DIR` (`data`).
Traffic is plain HTTP: before this leaves the local network, put HTTPS in front of it and set `HTTPS=1`,
so the sign-in cookie is only ever sent encrypted.

## Connecting a test phone by ADB

A debug build of the host app looks for the server on the phone's own port 8080, which ADB can
lead to this PC. Nothing is opened to the network. Repeat this after the phone or PC restarts.

```powershell
adb -s <serial> reverse tcp:8080 tcp:8080
```

Then sign in with Google in the app. Release builds need `-PserverUrl=https://...` instead.

There are two versions of the host app, built from the same code:

- The website version (the default) tests apps from Google Play, and also uploaded apps once an admin
  allows that host private apps (Admin → Hosts → Allow private apps). New hosts get Google Play apps
  only; phones from before Google sign-in, which have no host, take uploaded apps too.
- The Google Play version, built with `-Pedition=play`, tests only apps from Google Play and never
  downloads an app from this server. It tells the server so when it checks in, and the server never
  sends it an uploaded app. A developer whose only matching phones are of this kind is told to test
  from the Google Play link instead.

## For developers: `Authorization: Bearer <API key>`

| Request | Does |
|---|---|
| `POST /v1/session`, `DELETE /v1/session` | Website sign-in with `{"key"}`, and sign-out. Website requests also send `X-AndroTesting: 1` |
| `GET /v1/phones` | Phones: id, model, Android version, `ready` / `busy` / `away` |
| `POST /v1/apps?name=my.apk` | Upload; the body is the APK (up to 200 MB). The same file under the same name gives back the earlier upload |
| `GET /v1/usage?month=2026-12` | Your testing time that month, in total and per day |
| `GET /v1/keys`, `POST /v1/keys`, `DELETE /v1/keys/<id>` | Your API keys; make one with `{"name"}`. The key itself is shown only when it is made |
| `GET /v1/apps` | Your apps |
| `POST /v1/runs` | Start a test: `{"app", "script", "phone"?, "android"?}` |
| `GET /v1/runs`, `GET /v1/runs/<id>` | Your tests; one test with its steps |
| `GET /v1/runs/<id>/screenshots/<name>` | A screenshot named in a step |
| `POST /v1/runs/<id>/cancel` | Stop a test |

`status` is `queued`, `running` or `finished`; then `outcome` is `PASSED`, `FAILED`, `ERROR` (our side) or `CANCELLED`.

## For phones: `Authorization: Bearer <token>`

| Request | Does |
|---|---|
| `POST /v1/phone/signin/start` | Gives `{"clientId", "nonce"}` for Google's sign-in (no token needed yet) |
| `POST /v1/phone/signin` | `{"idToken", "nonce", "model", "android", "device"}` gives the phone its token |
| `GET /v1/phone/usage` | This phone's testing time this month and last month |
| `POST /v1/phone/next` | Ask for a test, only while able to run one. Waits up to 25 s; 204 means ask again |
| `GET /v1/phone/jobs/<job>/app` | Download the APK |
| `POST /v1/phone/jobs/<job>/alive` | Send every 30 s while testing. 409 means stop: the test is not yours any more |
| `PUT /v1/phone/jobs/<job>/screenshots/<name>` | Send a screenshot |
| `POST /v1/phone/jobs/<job>/result` | Send the runner's `result.json` |

## Rules

- A phone silent for 90 s loses its test, which goes to another phone. So does a test cut off by a locked phone.
- A phone that refuses a test, or has a problem of its own, is not offered that test again.
- After 5 cut-off tries, or a day without a free phone, the test ends as `ERROR`.
- Developers never see why a phone refused, because that can reveal which apps its owner has.
- `src/script.js` repeats the script rules of the phone's `TestScript.kt`. Change both together.
- Usage: a test that passed or failed counts the phone's own measure of its time, never more than the
  server saw, rounded up to whole seconds; a test the developer cancelled counts until the cancel.
  Nothing else counts, for either side. Months are calendar months in UTC. Prices are not set here.
- Accounts: developers sign up on the website with an email and a password (at least 10 characters,
  stored as a salted scrypt hash). A new account can sign in and make API keys at once, but uploads
  and tests wait until `approve`. Ten wrong passwords lock an email for 15 minutes; one address can
  make five accounts an hour. API keys are for the command-line tool and build servers only; they
  no longer sign in a browser. Email confirmation waits until the server can send email.
- Kept apps: a test may ask to leave its app on the phone afterwards (`keepMinutes`, 1 minute to
  30 days), for apps that must keep working in the background, such as step counters. Only phones
  whose host switched on "Let developers' apps stay" take such tests, at most 5 kept apps each.
  After a pass or fail the app stays, still running; its id is the test's id. Later tests name it
  with `install` and run on that copy, on that phone, without reinstalling it. It goes when the
  developer uninstalls it (`DELETE /v1/installs/<id>`), when its time is up (the phone also checks
  its own clock, offline too), or when the host removes it in the host app, which always wins.
  Time kept is recorded per month apart from testing time (`keptMs`), for both sides.
- Admin page: `make-admin <email>` lets an account see Admin on the website (only when signed in
  there; an API key never opens `/v1/admin/...`). It approves and suspends developers, gives new
  passwords, approves and suspends hosts, sets phones aside for one developer, starts a test of any
  developer's app on a chosen phone (it runs as theirs and ignores phones set aside), lists
  everyone's tests and shows the month's totals with a CSV download.
- The website: `/` is the landing page in the browser's language (English, French, German, Spanish or
  Portuguese; English when none match), and `/en`, `/fr`, `/de`, `/es`, `/pt` show one language. Edit only
  the English `public/landing.html`, add any new text to `tools/landing-i18n.json`, then run
  `node tools/landing-i18n.mjs` to rebuild the other four. `/app` is the developers' site and admin page,
  kept out of search results. `robots.txt`, `sitemap.xml`, the icons and the link-preview picture
  (`og.png`, 1200×630) are in `public/`; the pages and sitemap name https://androtesting.online. With `SITE_HOST=androtesting.online`, the
  landing pages, robots.txt and sitemap opened at any other address (the old www.smartdataset.online) move
  there for good (301); the API, the app download and `/app` keep working at the old address, which
  installed host apps use. The host app is
  downloaded from `/download/AndroTesting.apk`, served from `downloads/AndroTesting.apk` in the data folder.
- Hosts sign in with Google in the host app; there are no join codes. Set `GOOGLE_CLIENT_ID` to the
  *web* client ID from Google Cloud (not a secret). A host's phones share one balance. The setup
  bonus is given once per Google account and once per phone. New hosts wait for approval before
  their phones get tests or they can cash out. Emulators are refused unless `ALLOW_EMULATORS=1`.
- Google Play apps: `POST /v1/apps/play {link}` adds an app by its Play link (or package name),
  with no file. Only phones that report Google Play (`play: true` when checking in) take its
  tests. The phone opens the app's Play page on the hidden display, presses Install, waits, and
  removes the app afterwards like any other. Free apps only. An app the host already has is
  refused, so their copy and data are never touched. The website and the command-line tool keep
  apps for 15 days unless told otherwise.
