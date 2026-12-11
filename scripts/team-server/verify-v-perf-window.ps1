param(
    [DateTimeOffset]$Until = [DateTimeOffset]::UtcNow,
    [DateTimeOffset]$Since = $Until.AddHours(-1)
)
$ErrorActionPreference = 'Stop'
$reader = Get-Content -Raw -Encoding UTF8 -LiteralPath (Join-Path $PSScriptRoot 'verify-v-perf-window.cjs')
Invoke-Command -ComputerName 'AI-TEST-PC.linshimuye.local' -Authentication Kerberos -ArgumentList $reader,$Since.UtcDateTime.ToString('o'),$Until.UtcDateTime.ToString('o') -ScriptBlock {
    param($source,$start,$end)
    $deploy = 'E:\CreativeStudio\deployment'
    $id = (Get-Content -Raw -LiteralPath (Join-Path $deploy 'service\current-release.json') | ConvertFrom-Json).releaseId
    if ($id -notmatch '^[a-zA-Z0-9._-]+$' -or $id -in @('.','..')) { throw 'invalid_release_id' }
    $runtime = Join-Path $deploy ('releases\' + $id)
    Set-Location -LiteralPath (Join-Path $runtime 'app')
    $source | & (Join-Path $runtime 'runtimes\node\node.exe') - 'D:\CreativeStudio\data\data\workbench.db' $start $end
    if ($LASTEXITCODE -ne 0) { throw 'pilot_verification_failed' }
}
