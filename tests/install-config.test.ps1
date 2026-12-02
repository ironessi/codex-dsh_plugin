# Regression test for lib/codex-config.ps1 (Windows PowerShell 5.1 compatible).
# Run: powershell -NoProfile -ExecutionPolicy Bypass -File tests\install-config.test.ps1
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot '..\lib\codex-config.ps1')

$failures = New-Object System.Collections.Generic.List[string]
function Assert-Equal($Actual, $Expected, [string]$What) {
    if ($Actual -ne $Expected) { $failures.Add("$What`: expected [$Expected] got [$Actual]") }
}
function Assert-Contains([string]$Haystack, [string]$Needle, [string]$What) {
    if ($Haystack.IndexOf($Needle, [System.StringComparison]::Ordinal) -lt 0) { $failures.Add("$What`: missing [$Needle]") }
}
function Assert-Absent([string]$Haystack, [string]$Needle, [string]$What) {
    if ($Haystack.IndexOf($Needle, [System.StringComparison]::Ordinal) -ge 0) { $failures.Add("$What`: unexpected [$Needle]") }
}

$tmp = Join-Path ([System.IO.Path]::GetTempPath()) ('codex-cfg-test-' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $tmp | Out-Null
try {
    $cfg = Join-Path $tmp 'config.toml'
    $old = @"
model = "gpt-6-sol"

[plugins."documents@openai-primary-runtime"]
enabled = true

[marketplaces.dsh-local]
last_updated = "2026-01-01T00:00:00Z"
source_type = "local"
source = '\\?\C:\old\path'

[plugins."codex-dsh-bridge@dsh-local"]
enabled = true

[mcp_servers.dsh]
command = 'C:\old\node.exe'
args = ['C:\old\server.mjs']
startup_timeout_sec = 30
"@
    Write-TextNoBom $cfg $old

    $splat = @{
        ConfigPath    = $cfg
        MarketplaceId = 'dsh-local'
        PluginId      = 'codex-dsh-bridge'
        SourceLiteral = '\\?\C:\new\path'
        NodeLiteral   = 'C:\Program Files\nodejs\node.exe'
        ServerLiteral = 'C:\new\server.mjs'
    }
    # Run twice: the second run must not add a second copy of the tables.
    Update-CodexBridgeConfig @splat
    Update-CodexBridgeConfig @splat

    $text = [System.IO.File]::ReadAllText($cfg, [System.Text.Encoding]::UTF8)
    Assert-Equal ([regex]::Matches($text, '\[marketplaces\.dsh-local\]')).Count 1 'marketplace table count'
    Assert-Equal ([regex]::Matches($text, '\[plugins\."codex-dsh-bridge@dsh-local"\]')).Count 1 'plugin table count'
    Assert-Equal ([regex]::Matches($text, '\[mcp_servers\.dsh\]')).Count 1 'mcp table count'
    Assert-Contains $text "source = '\\?\C:\new\path'" 'new marketplace source'
    Assert-Absent $text 'C:\old\path' 'stale marketplace source'
    Assert-Absent $text 'C:\old\server.mjs' 'stale server path'
    Assert-Contains $text 'model = "gpt-6-sol"' 'unrelated top-level keys preserved'
    Assert-Contains $text '[plugins."documents@openai-primary-runtime"]' 'unrelated plugin tables preserved'

    $bytes = [System.IO.File]::ReadAllBytes($cfg)
    Assert-Equal (($bytes[0..2] -join ',')) '109,111,100' 'no BOM at file start'
}
finally {
    Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue
}

if ($failures.Count -gt 0) {
    Write-Host 'FAILED:' -ForegroundColor Red
    $failures | ForEach-Object { Write-Host "  - $_" }
    exit 1
}
Write-Host 'install-config tests passed'
exit 0
