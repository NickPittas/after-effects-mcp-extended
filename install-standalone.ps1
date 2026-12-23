param(
    [string]$AfterEffectsVersion = "2026"
)

$ErrorActionPreference = "Stop"
$repoRoot = Split-Path -Parent $MyInvocation.MyCommand.Path
$bridgeDirectory = $env:AE_MCP_BRIDGE_DIR
$bridgePathLabel = "AE_MCP_BRIDGE_DIR"
if ($null -eq $bridgeDirectory) {
    $bridgeDirectory = [Environment]::GetFolderPath('MyDocuments')
    $bridgePathLabel = "Windows Known Folder MyDocuments"
}
if ([string]::IsNullOrWhiteSpace($bridgeDirectory) -or $bridgeDirectory.IndexOf([char]0) -ge 0 -or $bridgeDirectory -match '[\r\n]') {
    throw "$bridgePathLabel must be a nonempty absolute path without NUL or newline characters."
}
$driveRootedBridgePath = $bridgeDirectory -match '^[A-Za-z]:[\\/]'
$uncBridgePath = [regex]::Match($bridgeDirectory, '^(?:\\\\|//)([^\\/]+)[\\/]([^\\/]+)(?:[\\/]|$)')
$fullyQualifiedUncBridgePath = $uncBridgePath.Success -and $uncBridgePath.Groups[1].Value -notin @(".", "?") -and $uncBridgePath.Groups[2].Value.Length -gt 0
if (-not ($driveRootedBridgePath -or $fullyQualifiedUncBridgePath)) {
    throw "$bridgePathLabel must be a fully qualified Windows path (drive-rooted or UNC)."
}
if ($bridgePathLabel -eq "Windows Known Folder MyDocuments") {
    $bridgeDirectory = Join-Path $bridgeDirectory "ae-mcp-bridge"
}
$panelSource = Join-Path $repoRoot "build\scripts\mcp-bridge-auto.jsx"
$mcpSource = Join-Path $repoRoot "dist\after-effects-mcp-extended.exe"
$chatSource = Join-Path $repoRoot "dist\after-effects-codex-chat.exe"
$piExtensionSource = Join-Path $repoRoot "assets\pi-after-effects-extension.ts"
$cepSource = Join-Path $repoRoot "cep"
$cepManifest = Join-Path $cepSource "CSXS\manifest.xml"
$chatLauncher = Join-Path $cepSource "bin\launch-chat.vbs"

foreach ($requiredFile in @($panelSource, $mcpSource, $chatSource, $piExtensionSource, $cepManifest, $chatLauncher)) {
    if (-not (Test-Path -LiteralPath $requiredFile)) {
        throw "Missing release file: $requiredFile"
    }
}

# Stop both background executables before replacing them. The MCP server can
# remain alive after After Effects closes because its CLI client owns it.
$installedExecutables = @("after-effects-codex-chat.exe", "after-effects-mcp-extended.exe")
$companions = Get-CimInstance Win32_Process | Where-Object {
    if (-not $_.ExecutablePath) { return $false }
    $processName = [System.IO.Path]::GetFileName($_.ExecutablePath)
    return $installedExecutables -contains $processName
}
$companions | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }
for ($attempt = 0; $attempt -lt 20; $attempt++) {
    $remaining = Get-CimInstance Win32_Process | Where-Object {
        if (-not $_.ExecutablePath) { return $false }
        $processName = [System.IO.Path]::GetFileName($_.ExecutablePath)
        return $installedExecutables -contains $processName
    }
    if (-not $remaining) { break }
    Start-Sleep -Milliseconds 150
}
$hostLock = Join-Path (Join-Path $bridgeDirectory "codex-chat") "host.lock"
$remainingCompanion = Get-CimInstance Win32_Process | Where-Object {
    $_.ExecutablePath -and [System.IO.Path]::GetFileName($_.ExecutablePath) -eq "after-effects-codex-chat.exe"
}
if (-not $remainingCompanion -and (Test-Path -LiteralPath $hostLock)) {
    Remove-Item -LiteralPath $hostLock -Force
}

$appFolder = Join-Path $env:APPDATA "AfterEffectsMCP"
New-Item -ItemType Directory -Path $appFolder -Force | Out-Null
Copy-Item -LiteralPath $mcpSource -Destination (Join-Path $appFolder "after-effects-mcp-extended.exe") -Force
Copy-Item -LiteralPath $chatSource -Destination (Join-Path $appFolder "after-effects-codex-chat.exe") -Force
Copy-Item -LiteralPath $piExtensionSource -Destination (Join-Path $appFolder "pi-after-effects-extension.ts") -Force
Copy-Item -LiteralPath $chatLauncher -Destination (Join-Path $appFolder "launch-chat.vbs") -Force

$extensionId = "com.nickpittas.aftereffectsmcpextended"
$extensionRoot = Join-Path $env:APPDATA "Adobe\CEP\extensions\$extensionId"
New-Item -ItemType Directory -Path $extensionRoot -Force | Out-Null
Copy-Item -Path (Join-Path $cepSource "*") -Destination $extensionRoot -Recurse -Force
Copy-Item -LiteralPath $panelSource -Destination (Join-Path $extensionRoot "jsx\mcp-bridge-core.jsx") -Force

$extensionBin = Join-Path $extensionRoot "bin"
New-Item -ItemType Directory -Path $extensionBin -Force | Out-Null
$extensionChat = Join-Path $extensionBin "after-effects-codex-chat.exe"
Copy-Item -LiteralPath $chatSource -Destination $extensionChat -Force

# AE 2026 uses CEP/CSXS 12. These adjacent versions make the local unsigned
# panel available to nearby supported After Effects releases as well.
foreach ($version in 9..12) {
    $key = "HKCU:\Software\Adobe\CSXS.$version"
    New-Item -Path $key -Force | Out-Null
    New-ItemProperty -Path $key -Name "PlayerDebugMode" -Value "1" -PropertyType String -Force | Out-Null
}

$aeFolder = "C:\Program Files\Adobe\Adobe After Effects $AfterEffectsVersion\Support Files\Scripts\ScriptUI Panels"
if (-not (Test-Path -LiteralPath $aeFolder)) {
    throw "After Effects $AfterEffectsVersion was not found at: $aeFolder"
}

$panelTarget = Join-Path $aeFolder "mcp-bridge-auto.jsx"
$copyScript = "Copy-Item -LiteralPath '$($panelSource.Replace("'", "''"))' -Destination '$($panelTarget.Replace("'", "''"))' -Force"
$encodedCopy = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($copyScript))
$elevated = Start-Process -FilePath "powershell.exe" -Verb RunAs -Wait -PassThru -ArgumentList "-NoProfile", "-EncodedCommand", $encodedCopy
if ($elevated.ExitCode -ne 0) {
    throw "After Effects panel installation failed with exit code $($elevated.ExitCode)."
}

$installedManifest = Join-Path $extensionRoot "CSXS\manifest.xml"
if (-not (Test-Path -LiteralPath $installedManifest) -or -not (Test-Path -LiteralPath $extensionChat)) {
    throw "CEP extension verification failed."
}

Write-Host "After Effects MCP Extended installed successfully."
Write-Host "Restart After Effects."
Write-Host "Open Window > Extensions > After Effects MCP Chat for the combined Chat and Bridge panel."
Write-Host "The separate Window > mcp-bridge-auto.jsx panel is optional."
Write-Host "The CEP panel starts its companion in the correct After Effects desktop context."
Write-Host "The chat panel supports Codex, Claude Code, Antigravity CLI (AGY), Kimi CLI, Pi, and OpenCode."
