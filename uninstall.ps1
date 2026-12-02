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

$marketplaceRoot = Join-Path $CodexHome "local-marketplaces\$MarketplaceId"
if (Test-Path -LiteralPath $marketplaceRoot) {
    Remove-Item -LiteralPath $marketplaceRoot -Recurse -Force
    Write-Host "removed marketplace dir: $marketplaceRoot"
}

$configPath = Join-Path $CodexHome 'config.toml'
if (Test-Path -LiteralPath $configPath) {
    Copy-Item -LiteralPath $configPath -Destination "$configPath.bak-$(Get-Date -Format 'yyyyMMdd-HHmmss')" -Force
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
    $utf8 = New-Object System.Text.UTF8Encoding($false)
    [System.IO.File]::WriteAllText($configPath, (($kept -join "`n") + "`n"), $utf8)
    Write-Host "config.toml cleaned: $configPath"
}

$skillTarget = Join-Path $CodexHome 'skills\dsh-tasks'
if (Test-Path -LiteralPath $skillTarget) {
    Remove-Item -LiteralPath $skillTarget -Recurse -Force
    Write-Host "removed skill copy: $skillTarget"
}

Write-Host 'Uninstall complete. Restart Codex Desktop to apply.'
