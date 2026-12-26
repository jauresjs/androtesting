# androtesting command-line tool

Runs a test on a real Android phone and ends with a clear pass or fail, so a build server can use it.
Needs Node 20 or newer, nothing else.

```powershell
$env:ANDROTESTING_KEY = "<a key from the API keys page>"
node cli\androtesting.mjs run --app app-debug.apk --script login.txt --junit results.xml
```

It uploads the app, waits for a phone, prints each step and saves `result.json` and the screenshots in
`test-results\<test id>`. Stopping it with Ctrl+C, or cancelling the build, cancels the test.

| Exit code | Meaning |
|---|---|
| 0 | Passed |
| 1 | Failed: a step failed or the app crashed |
| 2 | Did not run to the end: no free phone in time, cancelled, or a problem on our side. Worth retrying |
| 3 | Wrong command, file, script or key. Retrying will not help |

`node cli\androtesting.mjs --help` lists every option. The key is read only from `ANDROTESTING_KEY`, never from the command
line, so it does not end up in shell history or build logs. Set `ANDROTESTING_SERVER` to use a server other than this PC.

## In a build

```yaml
# GitHub Actions, for example
- run: node cli/androtesting.mjs run --app app/build/outputs/apk/debug/app-debug.apk --script tests/login.txt --junit androtesting.xml --timeout 20m
  env:
    ANDROTESTING_KEY: ${{ secrets.ANDROTESTING_KEY }}
    ANDROTESTING_SERVER: https://your-server
```

A build server elsewhere can only reach the server once it is online with HTTPS.

## Apps that work in the background

Some apps, such as step counters, have to keep running to be tested. `--keep` leaves the app on
the phone after the test, still running, for up to 30 days. Later tests run on that copy:

```
androtesting run --app steps.apk --script start.txt --keep 3d
androtesting run --kept <test id> --script check-tomorrow.txt
androtesting kept
androtesting uninstall <test id>
```

Only phones whose owners allow it take `--keep` tests, and the owner can remove the app at any time.

## Apps on Google Play

Instead of uploading, give a free app's Google Play link. The phone installs it from Google Play:

```
androtesting run --play "https://play.google.com/store/apps/details?id=com.example.app" --script test.txt
```

## Keeping apps by default

Tests keep their app on the phone for 15 days unless you say otherwise: `--keep 2h` for another
time, `--no-keep` to remove it right after the test. Build servers running many tests usually want
`--no-keep`.
