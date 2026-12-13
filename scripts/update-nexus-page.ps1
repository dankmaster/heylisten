param(
    [string]$Version,
    [string]$PagePath,
    [string]$ChangelogPath,
    [string]$GameDomain = "slaythespire2",
    [string]$NexusModId,
    [string]$NexusApiKey,
    [switch]$SkipChangelog,
    [switch]$Save,
    [switch]$Force
)

$ErrorActionPreference = "Stop"

. (Join-Path $PSScriptRoot "common.ps1")

$repoRoot = Get-HeyListenRepoRoot

if ([string]::IsNullOrWhiteSpace($PagePath)) {
    $PagePath = Join-Path $repoRoot "docs\NEXUS_PAGE.md"
}

if ([string]::IsNullOrWhiteSpace($ChangelogPath)) {
    $ChangelogPath = Join-Path $repoRoot "CHANGELOG.md"
}

if (!(Test-Path -LiteralPath $PagePath)) {
    throw "Nexus page copy was not found: $PagePath"
}

if (!$SkipChangelog -and !(Test-Path -LiteralPath $ChangelogPath)) {
    throw "Changelog was not found: $ChangelogPath"
}

if ([string]::IsNullOrWhiteSpace($Version)) {
    $Version = Resolve-HeyListenVersion $null
}
else {
    $Version = Resolve-HeyListenVersion $Version
}

$NexusModId = Resolve-NexusModId -ModId $NexusModId
$NexusApiKey = Resolve-NexusApiKey -NexusApiKey $NexusApiKey

if ($Force -and !$Save) {
    throw "-Force requires -Save."
}
if ($Save -and !$Force) {
    Write-Warning "This will save public Nexus Mods page text and the Nexus changelog for Party Signals via the Nexus Mods v3 API. It does not upload or replace mod files."
    $confirmation = Read-Host "Type UPDATE NEXUS PAGE to continue"
    if ($confirmation -ne "UPDATE NEXUS PAGE") {
        throw "Nexus page update was cancelled."
    }
}

$node = Get-Command node -ErrorAction SilentlyContinue
if (!$node) {
    throw "Node.js 20 or newer is required for Nexus API v3 page updates."
}

$helperPath = Join-Path $PSScriptRoot "update-nexus-page.mjs"
if (!(Test-Path -LiteralPath $helperPath)) {
    throw "Nexus page helper missing: $helperPath"
}

$envNames = @(
    "NEXUSMODS_API_KEY",
    "NEXUS_PAGE_COPY_PATH",
    "NEXUS_CHANGELOG_PATH",
    "NEXUS_GAME_DOMAIN",
    "NEXUS_MOD_ID",
    "NEXUS_RELEASE_VERSION",
    "NEXUS_PAGE_SAVE",
    "NEXUS_SYNC_CHANGELOG"
)

$previousEnv = @{}
foreach ($name in $envNames) {
    $previousEnv[$name] = [Environment]::GetEnvironmentVariable($name, "Process")
}

try {
    $env:NEXUSMODS_API_KEY = $NexusApiKey
    $env:NEXUS_PAGE_COPY_PATH = (Resolve-Path -LiteralPath $PagePath).Path
    $env:NEXUS_CHANGELOG_PATH = if (!$SkipChangelog) { (Resolve-Path -LiteralPath $ChangelogPath).Path } else { "" }
    $env:NEXUS_GAME_DOMAIN = $GameDomain
    $env:NEXUS_MOD_ID = $NexusModId
    $env:NEXUS_RELEASE_VERSION = $Version
    $env:NEXUS_PAGE_SAVE = if ($Save) { "true" } else { "false" }
    $env:NEXUS_SYNC_CHANGELOG = if (!$SkipChangelog) { "true" } else { "false" }

    $outputLines = & $node.Source $helperPath 2>&1
    $exitCode = $LASTEXITCODE
    foreach ($entry in $outputLines) {
        $line = $entry.ToString().Replace($NexusApiKey, "***")
        Write-Host $line
    }

    if ($exitCode -ne 0) {
        throw "Nexus v3 page helper failed."
    }
}
finally {
    foreach ($name in $envNames) {
        [Environment]::SetEnvironmentVariable($name, $previousEnv[$name], "Process")
    }
}
