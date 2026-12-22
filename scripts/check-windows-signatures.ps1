param([string]$Directory = "release")
$ErrorActionPreference = "Stop"
$publisher = $env:AZURE_SIGNING_PUBLISHER
if ([string]::IsNullOrWhiteSpace($publisher)) { throw "Missing the Windows publisher" }

# The wrappers can start even if Windows subsequently blocks a helper or native library.
$unpacked = Join-Path $Directory "win-unpacked"
$required = @("Folio-Setup.exe", "Folio-Portable.exe", "win-unpacked/Folio.exe", "win-unpacked/resources/elevate.exe")
foreach ($name in $required) {
    if (!(Test-Path -LiteralPath (Join-Path $Directory $name) -PathType Leaf)) { throw "Missing $name" }
}
$files = @(Get-Item -LiteralPath (Join-Path $Directory "Folio-Setup.exe"), (Join-Path $Directory "Folio-Portable.exe"))
$files += Get-ChildItem -LiteralPath $unpacked -File -Recurse | Where-Object { $_.Extension -in ".exe", ".dll", ".node" }
foreach ($file in $files) {
    $signature = Get-AuthenticodeSignature -LiteralPath $file.FullName
    if ($signature.Status -ne "Valid" -or $signature.SignatureType -ne "Authenticode") {
        throw "Invalid embedded signature on $file ($($signature.Status))"
    }
    if ($signature.SignerCertificate.Subject -cne $publisher) { throw "Unexpected publisher on $file" }
    if (!$signature.TimeStamperCertificate) { throw "Missing signing timestamp on $file" }
}
Write-Host "Verified the publisher and timestamp on $($files.Count) Windows files."
