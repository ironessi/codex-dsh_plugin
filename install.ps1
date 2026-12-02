<#
.SYNOPSIS
  Installs the codex-dsh-bridge plugin into Codex Desktop.

.DESCRIPTION
  1. Creates/updates a local Codex marketplace at
     <CodexHome>\local-marketplaces\dsh\.agents\plugins\marketplace.json
  2. Copies this plugin into that marketplace.
  3. Registers the marketplace in <CodexHome>\config.toml, enables the plugin,
     and adds a direct [mcp_servers.dsh] entry (compatibility: the MCP tools are
     available even before a Codex UI re-materializes plugin caches).
  4. Copies the dsh-tasks skill to <CodexHome>\skills\dsh-tasks.

  Run from the repository root:  pwsh -File .\install.ps1
#>
[CmdletBinding()]
param(
    [string]$CodexHome = (Join-Path $env:USERPROFILE '.codex'),
    [string]$MarketplaceId = 'dsh-local',
    [string]$PluginId = 'codex-dsh-bridge',
    [string]$NodePath
)

$ErrorActionPreference = 'Stop'
$repoRoot = Split-Path -Parent $MyInvocation.MyCommand.Path
$sourcePlugin = Join-Path $repoRoot 'codex-plugin'
$serverSource = Join-Path $sourcePlugin 'server\index.mjs'

function Write-Step([string]$Message) { Write-Host "==> $Message" -ForegroundColor Cyan }
function Write-Ok([string]$Message)   { Write-Host "    $Message" -ForegroundColor Green }
function Write-Warn2([string]$Message){ Write-Host "    WARN: $Message" -ForegroundColor Yellow }

# Windows PowerShell 5.1 Set-Content writes a UTF-8 BOM; TOML/JSON consumers here
# must see plain UTF-8, so always write through .NET.
function Write-TextNoBom([string]$Path, [string]$Content) {
    $utf8 = New-Object System.Text.UTF8Encoding($false)
    [System.IO.File]::WriteAllText($Path, $Content, $utf8)
}

if (-not (Test-Path -LiteralPath $serverSource)) {
    throw "Cannot find $serverSource. Run install.ps1 from the repository root."
}
if (-not (Test-Path -LiteralPath $CodexHome)) {
    throw "Codex home not found: $CodexHome (is Codex installed and has it been started once?)"
}

# --- resolve node -----------------------------------------------------------
if ([string]::IsNullOrWhiteSpace($NodePath)) {
    $node = Get-Command node -ErrorAction SilentlyContinue
    if ($null -eq $node) { throw 'node.exe was not found on PATH. Install Node.js >= 18 or pass -NodePath.' }
    $NodePath = $node.Source
}
Write-Ok "node: $NodePath"
& $NodePath --version | ForEach-Object { Write-Ok "node version: $_" }

# --- marketplace ------------------------------------------------------------
$marketplaceRoot = Join-Path $CodexHome "local-marketplaces\$MarketplaceId"
$marketplaceMeta = Join-Path $marketplaceRoot '.agents\plugins'
$destinationPlugin = Join-Path $marketplaceRoot "plugins\$PluginId"
New-Item -ItemType Directory -Force -Path $marketplaceMeta, (Join-Path $marketplaceRoot 'plugins') | Out-Null

Write-Step "Copying plugin to $destinationPlugin"
if (Test-Path -LiteralPath $destinationPlugin) { Remove-Item -LiteralPath $destinationPlugin -Recurse -Force }
Copy-Item -LiteralPath $sourcePlugin -Destination $destinationPlugin -Recurse -Force
# The MCP declaration used by Codex executors must carry absolute paths.
$mcpFile = Join-Path $destinationPlugin '.mcp.json'
$absoluteServer = Join-Path $destinationPlugin 'server\index.mjs'

function Escape-TomlLiteral([string]$Value) { $Value.Replace("'", "''") }
function Escape-Json([string]$Value) { $Value.Replace('\', '\\').Replace('"', '\"') }

$mcpJson = @"
{
  "mcpServers": {
    "dsh": {
      "command": "$(Escape-Json $NodePath)",
      "args": ["$(Escape-Json $absoluteServer)"],
      "env": {}
    }
  }
}
"@
Write-TextNoBom $mcpFile $mcpJson
Write-Ok ".mcp.json -> $absoluteServer"

$marketplaceJson = @"
{
  "name": "$MarketplaceId",
  "interface": { "displayName": "DSH Local" },
  "plugins": [
    {
      "name": "$PluginId",
      "source": { "source": "local", "path": "./plugins/$PluginId" },
      "policy": { "installation": "AVAILABLE", "authentication": "ON_INSTALL" },
      "category": "Productivity"
    }
  ]
}
"@
Write-TextNoBom (Join-Path $marketplaceMeta 'marketplace.json') $marketplaceJson
Write-Ok "marketplace: $(Join-Path $marketplaceMeta 'marketplace.json')"

# --- config.toml ------------------------------------------------------------
$configPath = Join-Path $CodexHome 'config.toml'
if (-not (Test-Path -LiteralPath $configPath)) {
    New-Item -ItemType File -Path $configPath | Out-Null
}
Copy-Item -LiteralPath $configPath -Destination "$configPath.bak-$(Get-Date -Format 'yyyyMMdd-HHmmss')" -Force

# Read as real UTF-8: Windows PowerShell 5.1's Get-Content defaults to the ANSI
# code page on Chinese Windows and would mangle the existing `[projects.'C:\..\用户名\..']` tables.
$text = [System.IO.File]::ReadAllText($configPath, [System.Text.Encoding]::UTF8)
$lines = [System.Collections.Generic.List[string]]($text -split "`r?`n")
$headersToDrop = @(
    '^\[\s*marketplaces\.' + [regex]::Escape($MarketplaceId) + '\s*\]',
    '^\[\s*marketplaces\.' + [regex]::Escape($MarketplaceId) + '\.',
    '^\[\s*plugins\."' + [regex]::Escape($PluginId) + '@' + [regex]::Escape($MarketplaceId) + '"\s*\]',
    '^\[\s*mcp_servers\.dsh(\..*)?\s*\]'
)
$kept = [System.Collections.Generic.List[string]]::new()
$skipping = $false
foreach ($line in $lines) {
    if ($line -match '^\s*\[') {
        $skipping = $false
        foreach ($pattern in $headersToDrop) {
            if ($line -match $pattern) { $skipping = $true; break }
        }
    }
    if (-not $skipping) { $kept.Add($line) }
}
while ($kept.Count -gt 0 -and [string]::IsNullOrWhiteSpace($kept[$kept.Count - 1])) { $kept.RemoveAt($kept.Count - 1) }

$literalSource = Escape-TomlLiteral ("\\?\$marketplaceRoot")
$literalNode = Escape-TomlLiteral $NodePath
$literalServer = Escape-TomlLiteral $absoluteServer
$block = @"

[marketplaces.$MarketplaceId]
last_updated = "$(Get-Date -Format 'yyyy-MM-ddTHH:mm:ssZ')"
source_type = "local"
source = '$literalSource'

[plugins."$PluginId@$MarketplaceId"]
enabled = true

[mcp_servers.dsh]
command = '$literalNode'
args = ['$literalServer']
startup_timeout_sec = 30
"@
Write-TextNoBom $configPath (($kept -join "`n") + $block + "`n")
Write-Ok "config.toml updated: $configPath"

# --- skill copy ------------------------------------------------------------
$skillSource = Join-Path $sourcePlugin 'skills\dsh-tasks'
$skillTarget = Join-Path $CodexHome 'skills\dsh-tasks'
if (Test-Path -LiteralPath $skillTarget) { Remove-Item -LiteralPath $skillTarget -Recurse -Force }
Copy-Item -LiteralPath $skillSource -Destination $skillTarget -Recurse -Force
Write-Ok "skill: $skillTarget"

Write-Host ''
Write-Host 'Install complete.' -ForegroundColor Green
Write-Host ''
Write-Host 'Next steps:'
Write-Host '  1. Make sure the DSH side is running: install/enable the dsh-codex-bridge'
Write-Host '     Host plugin in DSH, then restart DSH so it writes %USERPROFILE%\.dsh\codex-bridge.json.'
Write-Host '  2. Restart Codex Desktop (quit from the tray, then relaunch) so it reloads config.toml.'
Write-Host '  3. In Codex, ask it to "check the DSH bridge with dsh_status".'
Write-Host ''
