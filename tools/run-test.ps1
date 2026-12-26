<#
.SYNOPSIS
  Runs an app and a test script on a connected phone's hidden display and fetches the results.
.EXAMPLE
  .\tools\run-test.ps1 -Serial 192.168.1.5:38741 -Apk .\sample\build\outputs\apk\debug\sample-debug.apk -Script .\sample\scripts\pass.txt
.NOTES
  Needs a debug build of AndroTesting, opened once, with Shizuku running. Exit code: 0 passed, 1 anything else.
#>
param(
    [Parameter(Mandatory)][string]$Serial,   # no default, so it can never pick the wrong phone
    [Parameter(Mandatory)][string]$Apk,
    [Parameter(Mandatory)][string]$Script,
    [string]$Out = "test-results",
    [int]$TimeoutSeconds = 720
)
$ErrorActionPreference = "Stop"
$adb = Join-Path $env:LOCALAPPDATA "Android\Sdk\platform-tools\adb.exe"
$app = "com.androtesting.host"
$tmp = "/data/local/tmp/androtesting"

function Invoke-Adb {
    $result = & $adb -s $Serial @args 2>&1
    if ($LASTEXITCODE -ne 0) { throw "adb $($args -join ' ') failed: $result" }
    $result
}

Invoke-Adb shell "mkdir -p $tmp" | Out-Null
try {
    Invoke-Adb push (Resolve-Path $Apk).Path "$tmp/app.apk" | Out-Null
    Invoke-Adb push (Resolve-Path $Script).Path "$tmp/script.txt" | Out-Null
    Invoke-Adb shell "run-as $app mkdir -p files/job && run-as $app rm -rf files/run" | Out-Null
    foreach ($f in "app.apk", "script.txt") {
        Invoke-Adb shell "run-as $app sh -c 'cat > files/job/$f' < $tmp/$f" | Out-Null
    }
    Invoke-Adb shell "am broadcast -a $app.debug.DISPLAY --es cmd run" | Out-Null

    $deadline = (Get-Date).AddSeconds($TimeoutSeconds)
    # [string]: comparing an empty list would otherwise count as a match.
    while ([string](Invoke-Adb shell "run-as $app ls files/run/result.json 2>/dev/null || true") -notmatch "result.json") {
        if ((Get-Date) -gt $deadline) { throw "No result after $TimeoutSeconds s. Is AndroTesting open on the phone?" }
        Start-Sleep -Seconds 1
    }

    $dir = Join-Path $Out (Get-Date -Format "yyyyMMdd-HHmmss")
    New-Item -ItemType Directory -Force $dir | Out-Null
    foreach ($f in (Invoke-Adb shell "run-as $app ls files/run") -split "\s+" | Where-Object { $_ }) {
        Invoke-Adb shell "run-as $app cat files/run/$f > $tmp/$f" | Out-Null
        Invoke-Adb pull "$tmp/$f" (Join-Path $dir $f) | Out-Null
    }
} finally {
    & $adb -s $Serial shell "rm -rf $tmp" 2>&1 | Out-Null
}

$r = Get-Content (Join-Path $dir "result.json") -Raw -Encoding UTF8 | ConvertFrom-Json
foreach ($s in $r.steps) {
    "{0}  {1}" -f $(if ($s.ok) { "pass" } else { "FAIL" }), $s.step
}
""
"$($r.outcome): $($r.message)"
"Results: $((Resolve-Path $dir).Path)"
exit $(if ($r.outcome -eq "PASSED") { 0 } else { 1 })
