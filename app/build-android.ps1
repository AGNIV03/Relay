# Builds the Android release with the self-contained toolchain from
# setup-android.ps1.
#   .\build-android.ps1        -> signed App Bundle (AAB) for Google Play
#   .\build-android.ps1 -Apk   -> also a release APK (for testing on a device)
# The AAB is signed with android\key.properties + the keystore when present;
# without them the build falls back to debug signing, which Play rejects.
param([switch]$Apk)
$ErrorActionPreference = "Stop"
$tools = "A:\stream\tools"
$flutter = "$tools\flutter\bin\flutter.bat"

$javaHome = (Get-ChildItem "$tools\jdk" -Directory | Where-Object { Test-Path "$($_.FullName)\bin\java.exe" } | Select-Object -First 1).FullName
$env:JAVA_HOME = $javaHome
$env:ANDROID_SDK_ROOT = "$tools\android-sdk"
$env:ANDROID_HOME = "$tools\android-sdk"

if (-not (Test-Path "$PSScriptRoot\android\key.properties")) {
  Write-Warning "android\key.properties not found: the bundle will be debug-signed and Google Play will reject it."
}

Write-Host "Building release App Bundle..."
$aab = "$PSScriptRoot\build\app\outputs\bundle\release\app-release.aab"
# Remove the previous bundle first, so a failed build cannot pass off an old file.
if (Test-Path $aab) { Remove-Item $aab -Force }
& $flutter build appbundle --release
if ($LASTEXITCODE -eq 0 -and (Test-Path $aab)) {
  $mb = [math]::Round((Get-Item $aab).Length / 1MB, 1)
  Write-Host ""
  Write-Host "AAB ready: $aab  ($mb MB)"
  Write-Host "Upload it to Google Play Console (Production or a testing track)."
} else {
  Write-Host "Build did not produce an AAB. Check the output above."
}

if ($Apk) {
  Write-Host ""
  Write-Host "Building release APK..."
  & $flutter build apk --release
  $apkPath = "$PSScriptRoot\build\app\outputs\flutter-apk\app-release.apk"
  if (Test-Path $apkPath) {
    $mb = [math]::Round((Get-Item $apkPath).Length / 1MB, 1)
    Write-Host "APK ready: $apkPath  ($mb MB)"
  } else {
    Write-Host "Build did not produce an APK. Check the output above."
  }
}
