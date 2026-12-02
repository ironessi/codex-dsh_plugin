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
. (Join-Path $repoRoot 'lib\codex-config.ps1')

function Write-Step([string]$Message) { Write-Host "==> $Message" -ForegroundColor Cyan }
function Write-Ok([string]$Message)   { Write-Host "    $Message" -ForegroundColor Green }
function Write-Warn2([string]$Message){ Write-Host "    WARN: $Message" -ForegroundColor Yellow }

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

$literalSource = Escape-TomlLiteral ("\\?\$marketplaceRoot")
$literalNode = Escape-TomlLiteral $NodePath
$literalServer = Escape-TomlLiteral $absoluteServer
Update-CodexBridgeConfig -ConfigPath $configPath -MarketplaceId $MarketplaceId -PluginId $PluginId -SourceLiteral $literalSource -NodeLiteral $literalNode -ServerLiteral $literalServer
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
