<#
.SYNOPSIS
  Packages NASEER Universal CAE Studio into a self-contained Sovereign On-Premise Pack
  under ./sovereign_dist/naseer-sovereign-<version>.
.EXAMPLE
  .\deploy\build_sovereign_pack.ps1
  .\deploy\build_sovereign_pack.ps1 -IncludeImages
#>
param(
  [switch]$IncludeImages,
  [string]$Version = (Get-Date -Format "yyyyMMdd")
)

$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot
Set-Location $root

$packRoot = Join-Path $root "sovereign_dist\naseer-sovereign-$Version"
if (Test-Path $packRoot) { Remove-Item -Recurse -Force $packRoot }
New-Item -ItemType Directory -Path $packRoot | Out-Null
New-Item -ItemType Directory -Path (Join-Path $packRoot "deploy") | Out-Null

Write-Host "[1/4] Building latest production frontend (./dist)..."
npm run build

Write-Host "[2/4] Copying Sovereign deployment manifests & frontend bundle..."
Copy-Item -Recurse -Force "dist" (Join-Path $packRoot "dist")
Copy-Item -Force "docker-compose.production.yml" $packRoot
Copy-Item -Force ".env.production.example" $packRoot
Copy-Item -Force "deploy\Caddyfile" (Join-Path $packRoot "deploy\Caddyfile")
Copy-Item -Force "deploy\install_sovereign.sh" (Join-Path $packRoot "deploy\install_sovereign.sh")
Copy-Item -Force "deploy\backup_restore.sh" (Join-Path $packRoot "deploy\backup_restore.sh")
Copy-Item -Force "deploy\DEPLOYMENT_RUNBOOK.md" (Join-Path $packRoot "deploy\DEPLOYMENT_RUNBOOK.md")

if ($IncludeImages) {
  Write-Host "[3/4] Exporting local Docker images for 100% Air-Gapped offline installation..."
  $imgDir = Join-Path $packRoot "images"
  New-Item -ItemType Directory -Path $imgDir | Out-Null
  $tarPath = Join-Path $imgDir "naseer_images.tar"

  $containers = @("naseer_prod_caddy", "naseer_prod_postgres", "naseer_prod_redis", "naseer_prod_minio", "naseer_prod_api", "naseer_prod_worker")
  $images = @()
  foreach ($c in $containers) {
    $img = (docker inspect --format '{{.Config.Image}}' $c 2>$null)
    if ($img) { $images += $img }
  }
  $images = $images | Select-Object -Unique
  if ($images.Count -eq 0) {
    throw "No running production containers found to export images. Run docker compose up first."
  }
  Write-Host ("Exporting images: " + ($images -join ", "))
  docker save -o $tarPath @images
} else {
  Write-Host "[3/4] Skipping Docker image export (pass -IncludeImages for 100% offline air-gapped tar)."
}

Write-Host "[4/4] Generating SHA-256 package manifest..."
$manifestPath = Join-Path $packRoot "SHA256SUMS.txt"
Get-ChildItem -Path $packRoot -Recurse -File | Where-Object { $_.Name -ne "SHA256SUMS.txt" } | ForEach-Object {
  $h = (Get-FileHash -Algorithm SHA256 $_.FullName).Hash.ToLower()
  $rel = $_.FullName.Substring($packRoot.Length + 1).Replace('\', '/')
  "$h  $rel"
} | Set-Content -Path $manifestPath -Encoding UTF8

Write-Host ""
Write-Host "Sovereign Pack ready at: $packRoot"