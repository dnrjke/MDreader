$ErrorActionPreference = 'Stop'
Set-Location -LiteralPath $PSScriptRoot

$node = (Get-Command node.exe -ErrorAction Stop).Source
$vite = Join-Path $PSScriptRoot 'node_modules\vite\bin\vite.js'
& $node $vite build
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

Push-Location (Join-Path $PSScriptRoot 'launcher')
cargo build --release
$code = $LASTEXITCODE
Pop-Location
if ($code -ne 0) { exit $code }

$outDir = Join-Path $PSScriptRoot 'release'
New-Item -ItemType Directory -Force -Path $outDir | Out-Null
Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'launcher\target\release\MDreader.exe') -Destination (Join-Path $outDir 'MDreader.exe') -Force
Write-Output (Join-Path $outDir 'MDreader.exe')
