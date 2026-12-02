<#
.SYNOPSIS
  Removes the codex-dsh-bridge plugin from Codex Desktop (reverses install.ps1).
#>
[CmdletBinding()]
param(
    [string]$CodexHome = (Join-Path $env:USERPROFILE '.codex'),
    [string]$MarketplaceId = 'dsh-local',
    [string]$PluginId = 'codex-dsh-bridge'
)

$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'lib\codex-config.ps1')

$marketplaceRoot = Join-Path $CodexHome "local-marketplaces\$MarketplaceId"
if (Test-Path -LiteralPath $marketplaceRoot) {
    Remove-Item -LiteralPath $marketplaceRoot -Recurse -Force
    Write-Host "removed marketplace dir: $marketplaceRoot"
}

$configPath = Join-Path $CodexHome 'config.toml'
if (Test-Path -LiteralPath $configPath) {
    Copy-Item -LiteralPath $configPath -Destination "$configPath.bak-$(Get-Date -Format 'yyyyMMdd-HHmmss')" -Force
    Remove-CodexBridgeConfig -ConfigPath $configPath -MarketplaceId $MarketplaceId -PluginId $PluginId
    Write-Host "config.toml cleaned: $configPath"
}

$skillTarget = Join-Path $CodexHome 'skills\dsh-tasks'
if (Test-Path -LiteralPath $skillTarget) {
    Remove-Item -LiteralPath $skillTarget -Recurse -Force
    Write-Host "removed skill copy: $skillTarget"
}

Write-Host 'Uninstall complete. Restart Codex Desktop to apply.'
