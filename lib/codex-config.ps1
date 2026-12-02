# Shared config.toml editing for the Codex side of the bridge.
# Dot-source from install.ps1 / uninstall.ps1 and the regression test.

function Write-TextNoBom([string]$Path, [string]$Content) {
    $utf8 = New-Object System.Text.UTF8Encoding($false)
    [System.IO.File]::WriteAllText($Path, $Content, $utf8)
}

<#
.SYNOPSIS
  Header patterns of the tables this repository owns inside config.toml.

.DESCRIPTION
  The array elements are built as explicit scalars on purpose: a bare
  `'a' + $x + 'b', 'c' + ...` list binds surprisingly in Windows PowerShell 5.1
  and can collapse into a single array-valued element, which silently disables
  de-duplication and leaves Codex unable to parse its config.
#>
function Get-CodexBridgeDropPatterns {
    param([Parameter(Mandatory)][string]$MarketplaceId, [Parameter(Mandatory)][string]$PluginId)
    $market = [regex]::Escape($MarketplaceId)
    $plugin = [regex]::Escape($PluginId)
    return @(
        ('^\[\s*marketplaces\.' + $market + '\s*\]'),
        ('^\[\s*marketplaces\.' + $market + '\.'),
        ('^\[\s*plugins\."' + $plugin + '@' + $market + '"\s*\]'),
        ('^\[\s*mcp_servers\.dsh(\..*)?\s*\]')
    )
}

function Get-KeptCodexConfigLines {
    param([Parameter(Mandatory)][string]$ConfigPath, [Parameter(Mandatory)][string[]]$HeadersToDrop)
    if (-not (Test-Path -LiteralPath $ConfigPath)) { return ,(New-Object System.Collections.Generic.List[string]) }

    $text = [System.IO.File]::ReadAllText($ConfigPath, [System.Text.Encoding]::UTF8)
    $lines = $text -split "`r?`n"
    $kept = New-Object System.Collections.Generic.List[string]
    $skipping = $false
    foreach ($line in $lines) {
        if ($line -match '^\s*\[') {
            $skipping = $false
            foreach ($pattern in $HeadersToDrop) {
                if ($line -match $pattern) { $skipping = $true; break }
            }
        }
        if (-not $skipping) { [void]$kept.Add($line) }
    }
    return ,$kept
}

<#
.SYNOPSIS
  Idempotently writes the bridge tables into a Codex config.toml.
#>
function Update-CodexBridgeConfig {
    param(
        [Parameter(Mandatory)][string]$ConfigPath,
        [Parameter(Mandatory)][string]$MarketplaceId,
        [Parameter(Mandatory)][string]$PluginId,
        [Parameter(Mandatory)][string]$SourceLiteral,
        [Parameter(Mandatory)][string]$NodeLiteral,
        [Parameter(Mandatory)][string]$ServerLiteral
    )

    if (-not (Test-Path -LiteralPath $ConfigPath)) {
        New-Item -ItemType File -Path $ConfigPath | Out-Null
    }

    $kept = Get-KeptCodexConfigLines -ConfigPath $ConfigPath -HeadersToDrop (Get-CodexBridgeDropPatterns -MarketplaceId $MarketplaceId -PluginId $PluginId)
    while ($kept.Count -gt 0 -and [string]::IsNullOrWhiteSpace($kept[$kept.Count - 1])) {
        $kept.RemoveAt($kept.Count - 1)
    }

    $block = @"

[marketplaces.$MarketplaceId]
last_updated = "$(Get-Date -Format 'yyyy-MM-ddTHH:mm:ssZ')"
source_type = "local"
source = '$SourceLiteral'

[plugins."$PluginId@$MarketplaceId"]
enabled = true

[mcp_servers.dsh]
command = '$NodeLiteral'
args = ['$ServerLiteral']
startup_timeout_sec = 30
"@

    Write-TextNoBom $ConfigPath (($kept -join "`n") + $block + "`n")
}

<#
.SYNOPSIS
  Removes every bridge-owned table from a Codex config.toml.
#>
function Remove-CodexBridgeConfig {
    param(
        [Parameter(Mandatory)][string]$ConfigPath,
        [Parameter(Mandatory)][string]$MarketplaceId,
        [Parameter(Mandatory)][string]$PluginId
    )

    if (-not (Test-Path -LiteralPath $ConfigPath)) { return }

    $kept = Get-KeptCodexConfigLines -ConfigPath $ConfigPath -HeadersToDrop (Get-CodexBridgeDropPatterns -MarketplaceId $MarketplaceId -PluginId $PluginId)
    while ($kept.Count -gt 0 -and [string]::IsNullOrWhiteSpace($kept[$kept.Count - 1])) {
        $kept.RemoveAt($kept.Count - 1)
    }
    Write-TextNoBom $ConfigPath (($kept -join "`n") + "`n")
}
