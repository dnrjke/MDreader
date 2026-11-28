# Source launcher. Paths are passed to CreateProcess as UTF-16 arguments.
# Nothing here is handed to cmd.exe /c start, which expands %NAME% and
# depends on the system ANSI code page.
$ErrorActionPreference = 'Stop'
try { $Host.UI.RawUI.WindowTitle = 'MDreader' } catch {}

function Stop-With([string]$Message) {
  Write-Host $Message
  Write-Host 'Enter 키를 누르면 이 창이 닫힙니다.'
  try { [void](Read-Host) } catch {}
  exit 1
}

function Quote-WinArg([string]$Value) {
  if ($Value -notmatch '[\s\t"]') { return $Value }
  $sb = New-Object System.Text.StringBuilder
  [void]$sb.Append('"')
  $slashes = 0
  foreach ($ch in $Value.ToCharArray()) {
    if ($ch -eq '\') { $slashes++; continue }
    if ($ch -eq '"') {
      [void]$sb.Append('\', ($slashes * 2 + 1))
      [void]$sb.Append('"')
      $slashes = 0
      continue
    }
    if ($slashes -gt 0) { [void]$sb.Append('\', $slashes); $slashes = 0 }
    [void]$sb.Append($ch)
  }
  if ($slashes -gt 0) { [void]$sb.Append('\', ($slashes * 2)) }
  [void]$sb.Append('"')
  $sb.ToString()
}

function Start-Native {
  param(
    [Parameter(Mandatory = $true)][string]$File,
    [string[]]$ArgumentList = @(),
    [string]$WorkingDirectory = '',
    [switch]$Wait
  )
  $psi = New-Object System.Diagnostics.ProcessStartInfo
  $psi.FileName = $File
  $psi.UseShellExecute = $false
  $psi.Arguments = (($ArgumentList | ForEach-Object { Quote-WinArg $_ }) -join ' ')
  if ($WorkingDirectory) { $psi.WorkingDirectory = $WorkingDirectory }
  $proc = [Diagnostics.Process]::Start($psi)
  if (-not $Wait) { return $proc }
  $proc.WaitForExit()
  return $proc.ExitCode
}

function Find-Browser {
  $names = @('msedge.exe', 'chrome.exe')
  $hives = @(
    'HKCU:\SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths',
    'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths'
  )
  foreach ($name in $names) {
    foreach ($hive in $hives) {
      $key = Join-Path $hive $name
      if (-not (Test-Path -LiteralPath $key)) { continue }
      try { $raw = (Get-ItemProperty -LiteralPath $key).'(default)' } catch { continue }
      if (-not $raw) { continue }
      $path = ([string]$raw).Trim().Trim('"')
      if ($path -and (Test-Path -LiteralPath $path)) { return $path }
    }
  }
  $bases = @()
  foreach ($var in @('ProgramFiles(x86)', 'ProgramFiles', 'LOCALAPPDATA')) {
    $value = [Environment]::GetEnvironmentVariable($var)
    if ($value) { $bases += $value }
  }
  foreach ($rel in @(
    'Microsoft\Edge\Application\msedge.exe',
    'Google\Chrome\Application\chrome.exe'
  )) {
    foreach ($base in $bases) {
      $path = [IO.Path]::Combine($base, $rel)
      if (Test-Path -LiteralPath $path) { return $path }
    }
  }
  return $null
}

function Open-Reader {
  $url = 'http://localhost:4731/'
  $browser = Find-Browser
  if (-not $browser) {
    $psi = New-Object System.Diagnostics.ProcessStartInfo
    $psi.FileName = $url
    $psi.UseShellExecute = $true
    [void][Diagnostics.Process]::Start($psi)
    return
  }
  Start-Native -File $browser -ArgumentList @(
    "--app=$url",
    "--disable-translate",
    "--disable-features=Translate"
  ) | Out-Null
}

function Test-Tcp([string]$HostName) {
  $client = New-Object System.Net.Sockets.TcpClient
  try {
    $wait = $client.BeginConnect($HostName, 4731, $null, $null)
    if (-not $wait.AsyncWaitHandle.WaitOne(400)) { return $false }
    $client.EndConnect($wait)
    return $true
  } catch {
    return $false
  } finally {
    $client.Close()
  }
}

function Test-Listening {
  (Test-Tcp '127.0.0.1') -or (Test-Tcp '::1')
}

function Test-MDreader {
  foreach ($url in @('http://127.0.0.1:4731/', 'http://[::1]:4731/')) {
    try {
      $request = [Net.WebRequest]::Create($url)
      $request.Timeout = 2000
      $response = $request.GetResponse()
      $reader = New-Object IO.StreamReader($response.GetResponseStream())
      $body = $reader.ReadToEnd()
      $reader.Close()
      $response.Close()
      if ($body -like '*<title>MDreader</title>*') { return $true }
    } catch {}
  }
  return $false
}

function Get-Node {
  $cmd = Get-Command node.exe -ErrorAction SilentlyContinue
  if (-not $cmd) { Stop-With 'Node.js가 필요합니다.' }
  $cmd.Source
}

function Get-NpmCli([string]$Node) {
  $dir = Split-Path -Parent $Node
  $candidates = @(
    (Join-Path $dir 'node_modules\npm\bin\npm-cli.js'),
    (Join-Path (Split-Path -Parent $dir) 'node_modules\npm\bin\npm-cli.js')
  )
  foreach ($candidate in $candidates) {
    if (Test-Path -LiteralPath $candidate) { return $candidate }
  }
  Stop-With 'npm을 찾지 못했습니다.'
}

$root = (Get-Location).ProviderPath
if (Test-Listening) {
  if (Test-MDreader) {
    Open-Reader
    exit 0
  }
  Stop-With '4731 포트를 다른 프로그램이 사용 중입니다.'
}

$node = Get-Node
$npm = Get-NpmCli $node
if (-not (Test-Path -LiteralPath (Join-Path $root 'node_modules'))) {
  $code = Start-Native -File $node -ArgumentList @($npm, 'install') -WorkingDirectory $root -Wait
  if ($code -ne 0) { Stop-With '의존성 설치에 실패했습니다.' }
}
if (-not (Test-Path -LiteralPath (Join-Path $root 'dist\index.html'))) {
  $code = Start-Native -File $node -ArgumentList @($npm, 'run', 'build') -WorkingDirectory $root -Wait
  if ($code -ne 0) { Stop-With '빌드에 실패했습니다.' }
}

$vite = Join-Path $root 'node_modules\vite\bin\vite.js'
if (-not (Test-Path -LiteralPath $vite)) { Stop-With 'vite를 찾지 못했습니다.' }
$server = Start-Native -File $node -ArgumentList @($vite, 'preview', '--port', '4731', '--strictPort') -WorkingDirectory $root

$ready = $false
for ($i = 0; $i -lt 40; $i++) {
  if ($server.HasExited) { break }
  if (Test-Listening) { $ready = $true; break }
  Start-Sleep -Milliseconds 500
}
if (-not $ready) {
  try { if (-not $server.HasExited) { $server.Kill() } } catch {}
  Stop-With '서버가 열리지 않았습니다.'
}

Open-Reader
Write-Host '이 창을 닫으면 뷰어도 멈춥니다.'
$server.WaitForExit()
exit 0
