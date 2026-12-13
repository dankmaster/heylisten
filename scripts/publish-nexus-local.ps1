param(
    [string]$Version,
    [string]$BuildRoot = $(if ($env:PARTYSIGNALS_BUILD_ROOT) { $env:PARTYSIGNALS_BUILD_ROOT } else { $env:HEYLISTEN_BUILD_ROOT }),
    [string]$FileGroupId = $env:NEXUSMODS_FILE_GROUP_ID,
    [string]$NexusModId = $env:NEXUSMODS_MOD_ID,
    [string]$ZipPath,
    [string]$DisplayName,
    [string]$Description,
    [string]$FileCategory = "main",
    [string]$NexusApiKey,
    [switch]$ArchiveExistingFile,
    [switch]$NoDefaultModManagerDownload,
    [switch]$ConfigureApiKey,
    [switch]$VerifyNexusFileUi,
    [switch]$SkipNexusFileUiVerification,
    [switch]$DryRun
)

$ErrorActionPreference = "Stop"

. (Join-Path $PSScriptRoot "common.ps1")

$repoRoot = Split-Path -Parent $PSScriptRoot
$manifestPath = Join-Path $repoRoot "mod\partysignals\partysignals.json"
$fileDescriptionPath = Join-Path $repoRoot "docs\NEXUS_FILE_DESCRIPTION.md"

$Version = Resolve-HeyListenVersion $Version

$BuildRoot = Resolve-HeyListenBuildRoot $BuildRoot
$NexusModId = Resolve-NexusModId -ModId $NexusModId

if ([string]::IsNullOrWhiteSpace($ZipPath)) {
    $ZipPath = Resolve-HeyListenNexusStyleZipPath -BuildRoot $BuildRoot -Version $Version -NexusModId $NexusModId -Optional
    if ([string]::IsNullOrWhiteSpace($ZipPath)) {
        $ZipPath = Join-Path $BuildRoot "Party-Signals-$Version.zip"
    }
}

$FileGroupId = Resolve-NexusFileGroupId $FileGroupId
$DisplayName = Resolve-HeyListenReleaseDisplayName `
    -Version $Version `
    -DisplayName $DisplayName
$Description = Resolve-HeyListenReleaseNotes `
    -Version $Version `
    -Value $Description `
    -Path $fileDescriptionPath `
    -Default "Party Signals $Version for Slay the Spire 2."
Assert-HeyListenNexusFileDescription -Description $Description

if (!(Test-Path -LiteralPath $ZipPath)) {
    throw "Release zip was not found: $ZipPath"
}

$ZipPath = (Resolve-Path -LiteralPath $ZipPath).Path
$archiveExisting = if ($ArchiveExistingFile) { "true" } else { "false" }
$defaultModManagerDownload = if ($NoDefaultModManagerDownload) { "false" } else { "true" }

if ($DryRun) {
    Write-Host "Would upload to Nexus Mods:"
    Write-Host "  Zip: $ZipPath"
    Write-Host "  Version: $Version"
    Write-Host "  File group: $FileGroupId"
    Write-Host "  Display name: $DisplayName"
    Write-Host "  Description: $Description"
    Write-Host "  Category: $FileCategory"
    Write-Host "  Archive existing file: $archiveExisting"
    Write-Host "  Default mod-manager download: $defaultModManagerDownload"
    Write-Host "  Nexus API v3: /uploads + /mod-files/$FileGroupId/versions (update_mod_version=$($FileCategory -eq 'main'))"
    Write-Host "  Verify Nexus v3 metadata & mod-manager flags: true"
    Write-Host "  Verify Nexus file editor UI (optional browser): $($VerifyNexusFileUi.IsPresent -and !$SkipNexusFileUiVerification)"
    return
}

$gh = Get-Command gh -ErrorAction SilentlyContinue
if (!$gh) {
    throw "Nexus upload blocked: GitHub release check requires the GitHub CLI. Run publish-github-release.ps1 first from an environment with gh available."
}

$tag = "v$Version"
Push-Location $repoRoot
try {
    $previousErrorActionPreference = $ErrorActionPreference
    $ErrorActionPreference = "Continue"
    $releaseJson = & $gh.Source release view $tag --json assets,isDraft 2>$null
    $releaseViewExitCode = $LASTEXITCODE
    $ErrorActionPreference = $previousErrorActionPreference

    if ($releaseViewExitCode -ne 0) {
        throw "Nexus upload blocked: GitHub release $tag does not exist. Run .\scripts\publish-github-release.ps1 -NoDraft first, or use .\scripts\publish-local-release.ps1."
    }

    $release = $releaseJson | ConvertFrom-Json
    if ($release.isDraft) {
        throw "Nexus upload blocked: GitHub release $tag is still a draft. Publish it before uploading to Nexus."
    }

    $zipHash = ((Get-FileHash -LiteralPath $ZipPath -Algorithm SHA256).Hash).ToLowerInvariant()
    $matchingAssets = @($release.assets | Where-Object {
        $digest = [string]$_.digest
        $_.name.EndsWith(".zip") -and
            ![string]::IsNullOrWhiteSpace($digest) -and
            $digest.Replace("sha256:", "").ToLowerInvariant() -eq $zipHash
    })

    if ($matchingAssets.Count -eq 0) {
        $assetNames = @($release.assets |
            Where-Object { $_.name.EndsWith(".zip") } |
            ForEach-Object { $_.name }) -join ", "
        if ([string]::IsNullOrWhiteSpace($assetNames)) {
            $assetNames = "none"
        }

        throw "Nexus upload blocked: no public GitHub $tag zip asset matches the local package hash. Existing GitHub zip assets: $assetNames. Run .\scripts\publish-github-release.ps1 -NoDraft before uploading to Nexus."
    }
}
finally {
    Pop-Location
}

if ([string]::IsNullOrWhiteSpace($NexusApiKey)) {
    $NexusApiKey = Resolve-NexusApiKey -Optional
}

if ([string]::IsNullOrWhiteSpace($NexusApiKey)) {
    if (!$ConfigureApiKey) {
        throw "Nexus Mods API key is required. Add NEXUSMODS_API_KEY to .env, pass -NexusApiKey, or rerun with -ConfigureApiKey."
    }

    $secureApiKey = Read-Host "Nexus Mods API key" -AsSecureString
    $bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secureApiKey)
    try {
        $NexusApiKey = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr)
    }
    finally {
        if ($bstr -ne [IntPtr]::Zero) {
            [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr)
        }
    }

    if ([string]::IsNullOrWhiteSpace($NexusApiKey)) {
        throw "API key was empty."
    }

}

$node = Get-Command node -ErrorAction SilentlyContinue
if (!$node) {
    throw "Node.js 20 or newer is required to upload to Nexus Mods locally."
}

$uploaderPath = Join-Path $PSScriptRoot "upload-nexus-file.mjs"
if (!(Test-Path -LiteralPath $uploaderPath)) {
    throw "Nexus upload helper missing: $uploaderPath"
}

$envNames = @(
    "NEXUSMODS_API_KEY",
    "NEXUS_FILE_GROUP_ID",
    "NEXUS_UPLOAD_FILENAME",
    "NEXUS_UPLOAD_VERSION",
    "NEXUS_UPLOAD_DISPLAY_NAME",
    "NEXUS_UPLOAD_DESCRIPTION",
    "NEXUS_UPLOAD_FILE_CATEGORY",
    "NEXUS_ARCHIVE_EXISTING_FILE",
    "NEXUS_PRIMARY_MOD_MANAGER_DOWNLOAD",
    "NEXUS_ALLOW_MOD_MANAGER_DOWNLOAD",
    "NEXUS_SHOW_REQUIREMENTS_POP_UP",
    "NEXUS_UPDATE_MOD_VERSION",
    "NEXUS_VERIFY_MOD_MANAGER_DOWNLOAD",
    "NEXUS_GAME_DOMAIN",
    "NEXUS_MOD_ID"
)

$previousEnv = @{}
foreach ($name in $envNames) {
    $previousEnv[$name] = [Environment]::GetEnvironmentVariable($name, "Process")
}

try {
    $env:NEXUSMODS_API_KEY = $NexusApiKey
    $env:NEXUS_FILE_GROUP_ID = $FileGroupId
    $env:NEXUS_UPLOAD_FILENAME = $ZipPath
    $env:NEXUS_UPLOAD_VERSION = $Version
    $env:NEXUS_UPLOAD_DISPLAY_NAME = $DisplayName
    $env:NEXUS_UPLOAD_DESCRIPTION = $Description
    $env:NEXUS_UPLOAD_FILE_CATEGORY = $FileCategory
    $env:NEXUS_ARCHIVE_EXISTING_FILE = $archiveExisting
    $env:NEXUS_PRIMARY_MOD_MANAGER_DOWNLOAD = $defaultModManagerDownload
    $env:NEXUS_ALLOW_MOD_MANAGER_DOWNLOAD = "true"
    $env:NEXUS_SHOW_REQUIREMENTS_POP_UP = "false"
    $env:NEXUS_UPDATE_MOD_VERSION = if ($FileCategory -eq "main") { "true" } else { "false" }
    $env:NEXUS_VERIFY_MOD_MANAGER_DOWNLOAD = "true"
    $env:NEXUS_GAME_DOMAIN = "slaythespire2"
    $env:NEXUS_MOD_ID = $NexusModId

    $actionOutput = & $node.Source $uploaderPath 2>&1
    $actionExitCode = $LASTEXITCODE
    $uploadedFileId = $null
    foreach ($entry in $actionOutput) {
        $line = $entry.ToString()
        if ($line.StartsWith("::debug::")) {
            continue
        }

        if ($line -match '^file_id=(\d+)$') {
            $uploadedFileId = $Matches[1]
        }

        $line = $line.Replace($NexusApiKey, "***")
        $line = [Regex]::Replace($line, '"apikey"\s*:\s*"[^"]+"', '"apikey": "***"')
        Write-Host $line
    }

    if ($actionExitCode -ne 0) {
        if (![string]::IsNullOrWhiteSpace($uploadedFileId)) {
            throw "Nexus file $uploadedFileId was created, but a post-upload check failed. Inspect or repair that file before retrying; do not upload another copy."
        }
        throw "Nexus Mods upload failed."
    }

    if ($VerifyNexusFileUi -and !$SkipNexusFileUiVerification) {
        if ([string]::IsNullOrWhiteSpace($uploadedFileId)) {
            throw "Nexus file editor verification blocked: the upload helper did not report a Nexus file ID."
        }

        $verifyArgs = @{
            Version = $Version
            FileId = $uploadedFileId
            DisplayName = $DisplayName
            GameDomain = "slaythespire2"
            NexusModId = $NexusModId
        }

        if ($NoDefaultModManagerDownload) {
            $verifyArgs.NoDefaultModManagerDownload = $true
        }

        & (Join-Path $PSScriptRoot "verify-nexus-file-options.ps1") @verifyArgs
    }
}
finally {
    foreach ($name in $envNames) {
        [Environment]::SetEnvironmentVariable($name, $previousEnv[$name], "Process")
    }
}
