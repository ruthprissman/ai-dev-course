# free-memory.ps1 - find what slows the PC, and close leftovers of old Claude Code sessions.
# Ruth's rule (10.10.2026): close only what started before today and did nothing today. Never reboot.
# Never touches: today's sessions, her own Chrome, VS Code, the Claude app, Codex, Docker.
# Default = report only (dry run). -Kill = close.
param([switch]$Kill)
$ErrorActionPreference = 'SilentlyContinue'
$logDir = Join-Path $env:USERPROFILE 'tools'
$log = Join-Path $logDir 'memory-cleanup.log'

function Mem {
  $os = Get-CimInstance Win32_OperatingSystem
  [pscustomobject]@{
    TotalGB     = [math]::Round($os.TotalVisibleMemorySize/1MB,1)
    FreeGB      = [math]::Round($os.FreePhysicalMemory/1MB,1)
    CommitGB    = [math]::Round(($os.TotalVirtualMemorySize-$os.FreeVirtualMemory)/1MB,1)
    CommitMaxGB = [math]::Round($os.TotalVirtualMemorySize/1MB,1)
  }
}
function TopGroups($n) {
  Get-Process | Group-Object ProcessName | ForEach-Object {
    [pscustomobject]@{ Name=$_.Name; Count=$_.Count; GB=[math]::Round((($_.Group | Measure-Object PrivateMemorySize64 -Sum).Sum)/1GB,1) }
  } | Sort-Object GB -Descending | Select-Object -First $n | ForEach-Object { "  {0,-24} {1,4} procs {2,6} GB" -f $_.Name, $_.Count, $_.GB }
}
# values are copied at snapshot time (Process properties are live and would read the same later)
function Snap {
  $h = @{}
  foreach ($p in Get-Process) {
    $cpu = 0.0; if ($p.TotalProcessorTime) { $cpu = $p.TotalProcessorTime.TotalSeconds }
    $h[[int]$p.Id] = [pscustomobject]@{ Name = $p.ProcessName; Cpu = $cpu; PrivMB = $p.PrivateMemorySize64/1MB }
  }
  $h
}
function Cpu($p) { if ($p) { $p.Cpu } else { 0.0 } }

$m0 = Mem
"== memory now"
"  RAM free: $($m0.FreeGB) of $($m0.TotalGB) GB    commit: $($m0.CommitGB) of $($m0.CommitMaxGB) GB"
"== top memory (private GB, by process name)"
TopGroups 8

$today = (Get-Date).Date
$all = @(Get-CimInstance Win32_Process)
$byId = @{}; foreach ($p in $all) { $byId[[int]$p.ProcessId] = $p }
$kids = @{}
foreach ($p in $all) { $pp = [int]$p.ParentProcessId; if (-not $kids.ContainsKey($pp)) { $kids[$pp] = New-Object System.Collections.ArrayList }; [void]$kids[$pp].Add($p) }

# real descendants only: a child created after its parent (PIDs get reused)
function Get-Desc($root) {
  $out = New-Object System.Collections.ArrayList
  $queue = New-Object System.Collections.Queue; $queue.Enqueue($root)
  $seen = @{ ([int]$root.ProcessId) = $true }
  while ($queue.Count) {
    $x = $queue.Dequeue()
    if (-not $kids.ContainsKey([int]$x.ProcessId)) { continue }
    foreach ($k in $kids[[int]$x.ProcessId]) {
      if ($seen.ContainsKey([int]$k.ProcessId)) { continue }
      if ($k.CreationDate -lt $x.CreationDate) { continue }
      $seen[[int]$k.ProcessId] = $true; [void]$out.Add($k); $queue.Enqueue($k)
    }
  }
  $out
}
function Get-Anc($p) {
  $out = New-Object System.Collections.ArrayList
  $cur = $p
  for ($i = 0; $i -lt 50; $i++) {
    $pp = [int]$cur.ParentProcessId
    if (-not $byId.ContainsKey($pp)) { break }
    $par = $byId[$pp]
    if ($par.CreationDate -gt $cur.CreationDate) { break }
    [void]$out.Add($par); $cur = $par
  }
  $out
}
function Has-LiveParent($p) { $pp = [int]$p.ParentProcessId; $byId.ContainsKey($pp) -and $byId[$pp].CreationDate -le $p.CreationDate }

# Chrome: her own browser vs test / automation browsers
$s1 = Snap
$chrome = @{ main = 0.0; mainN = 0; test = 0.0; testN = 0 }
foreach ($c in $all | Where-Object { $_.Name -in 'chrome.exe','chrome-headless-shell.exe' }) {
  $mb = if ($s1.ContainsKey([int]$c.ProcessId)) { $s1[[int]$c.ProcessId].PrivMB } else { 0 }
  if ("$($c.CommandLine)" -match 'ms-playwright|mcp-chrome|playwright|puppeteer|--headless') { $chrome.test += $mb; $chrome.testN++ } else { $chrome.main += $mb; $chrome.mainN++ }
}
"== chrome"
"  her own Chrome:           {0,4} procs {1,6:N1} GB" -f $chrome.mainN, ($chrome.main/1024)
"  test/automation browsers: {0,4} procs {1,6:N1} GB" -f $chrome.testN, ($chrome.test/1024)

# my own chain: never touch it
$selfIds = @{}
if ($byId.ContainsKey([int]$PID)) { $selfIds[[int]$PID] = $true; foreach ($a in Get-Anc $byId[[int]$PID]) { $selfIds[[int]$a.ProcessId] = $true } }

# 1. old Claude Code sessions that did not work today.
# Every live session keeps ~/.claude/sessions/<pid>.json: status (busy/idle), updatedAt, sessionId, cwd, procStart.
# Worked today = status busy, or its record or its transcript was written today, or a live child started today.
# No record, or a record of an earlier process that had the same PID = can't tell = left open.
$sessDir = Join-Path $env:USERPROFILE '.claude\sessions'
$projDir = Join-Path $env:USERPROFILE '.claude\projects'
$epoch = [DateTime]'1970-01-01Z'
$projDirs = @(Get-ChildItem $projDir -Directory)
function Get-Record($c) {
  $f = Join-Path $sessDir "$($c.ProcessId).json"
  if (-not (Test-Path $f)) { return $null }
  try { $r = Get-Content $f -Raw | ConvertFrom-Json; $ps = [DateTime]::FromFileTime([int64]$r.procStart) } catch { return $null }
  if ([math]::Abs(($ps - $c.CreationDate).TotalSeconds) -gt 2) { return $null }
  $r
}
function MsLocal($ms) { if ($ms) { $epoch.AddMilliseconds([double]$ms).ToLocalTime() } else { [DateTime]::MinValue } }
function Last-Work($r) {
  $t = @((MsLocal $r.updatedAt), (MsLocal $r.statusUpdatedAt))
  if ($r.sessionId) {
    $tx = Join-Path (Join-Path $projDir ("$($r.cwd)" -replace '[^A-Za-z0-9]', '-')) "$($r.sessionId).jsonl"
    if (-not (Test-Path $tx)) { $tx = $projDirs | ForEach-Object { Join-Path $_.FullName "$($r.sessionId).jsonl" } | Where-Object { Test-Path $_ } | Select-Object -First 1 }
    if ($tx) { $t += (Get-Item $tx).LastWriteTime }
  }
  ($t | Measure-Object -Maximum).Maximum
}
$labels = @{}
$skipped = New-Object System.Collections.ArrayList
$cand = @()
foreach ($c in $all | Where-Object { $_.Name -eq 'claude.exe' -and "$($_.CommandLine)" -match 'stream-json' -and $_.CreationDate -lt $today }) {
  $started = $c.CreationDate.ToString('dd.MM HH:mm')
  $r = Get-Record $c
  if (-not $r) { [void]$skipped.Add("  keep   session pid $($c.ProcessId) started ${started}: no session record, can't tell if it worked today"); continue }
  $lbl = "'$($r.name)' in $(Split-Path -Leaf "$($r.cwd)")"
  $lw = Last-Work $r
  if ("$($r.status)" -eq 'busy') { [void]$skipped.Add("  keep   session $lbl started ${started}: busy (last update $($lw.ToString('dd.MM HH:mm')))"); continue }
  if ($lw -ge $today) { [void]$skipped.Add("  keep   session $lbl started ${started}: worked today, last at $($lw.ToString('HH:mm'))"); continue }
  if (@(Get-Desc $c | Where-Object { $_.CreationDate -ge $today }).Count) { [void]$skipped.Add("  keep   session $lbl started ${started}: started a process today"); continue }
  $labels[[int]$c.ProcessId] = "$lbl, last work $($lw.ToString('dd.MM HH:mm'))"
  $cand += $c
}
$candIds = @{}; foreach ($s in $cand) { $candIds[[int]$s.ProcessId] = $true }
$sessions = @()
foreach ($s in $cand) {
  $anc = @(Get-Anc $s)
  if (@($anc | Where-Object { $_.Name -eq 'claude.exe' -and -not $candIds.ContainsKey([int]$_.ProcessId) }).Count) {
    [void]$skipped.Add(("  keep   session {0} started {1}: runs inside the Claude app or another open session" -f $labels[[int]$s.ProcessId], $s.CreationDate.ToString('dd.MM HH:mm'))); continue
  }
  if (@($anc | Where-Object { $candIds.ContainsKey([int]$_.ProcessId) }).Count) { continue }  # closed with its parent
  $sessions += $s
}
$sessIds = @{}; foreach ($s in $sessions) { $sessIds[[int]$s.ProcessId] = $true }
# everything under a claude.exe that stays open stays open
$keep = @{}
foreach ($c in $all | Where-Object { $_.Name -eq 'claude.exe' -and -not $sessIds.ContainsKey([int]$_.ProcessId) }) {
  foreach ($d in @(Get-Desc $c)) { $keep[[int]$d.ProcessId] = $true }
}
$inSess = @{}; foreach ($s in $sessions) { foreach ($d in @(Get-Desc $s)) { $inSess[[int]$d.ProcessId] = $true } }
# 2. old dev servers
$servers = @($all | Where-Object {
  $_.Name -eq 'node.exe' -and $_.CreationDate -lt $today -and -not $keep.ContainsKey([int]$_.ProcessId) -and -not $inSess.ContainsKey([int]$_.ProcessId) -and
  "$($_.CommandLine)" -match 'vite|next dev|webpack-dev-server|serve\b'
})
# 3. orphan connectors and test browsers from before today
$orphans = @($all | Where-Object {
  $_.CreationDate -lt $today -and -not (Has-LiveParent $_) -and -not $keep.ContainsKey([int]$_.ProcessId) -and (
    ($_.Name -in 'node.exe','cmd.exe' -and "$($_.CommandLine)" -match '@playwright/mcp|@21st-dev/magic|mcp') -or
    ($_.Name -in 'chrome.exe','chrome-headless-shell.exe' -and "$($_.CommandLine)" -match 'ms-playwright|mcp-chrome|playwright|puppeteer')
  )
})

$targets = @($sessions) + @($servers) + @($orphans)
$trees = @{}
foreach ($t in $targets) { $trees[[int]$t.ProcessId] = @($t) + @(Get-Desc $t) }

# working right now? sample CPU twice, 6 s apart
$s2 = Snap
Start-Sleep -Seconds 6
$s3 = Snap
$go = @()
foreach ($t in $targets) {
  $tid = [int]$t.ProcessId
  $ids = @($trees[$tid] | ForEach-Object { [int]$_.ProcessId })
  if (@($ids | Where-Object { $selfIds.ContainsKey($_) }).Count) { [void]$skipped.Add("  keep   $($t.Name) $tid : part of this conversation"); continue }
  $delta = 0.0; foreach ($id in $ids) { if ($s2.ContainsKey($id) -and $s3.ContainsKey($id)) { $delta += (Cpu $s3[$id]) - (Cpu $s2[$id]) } }
  $work = @($trees[$tid] | ForEach-Object { $_.Name } | Where-Object { $_ -match '^(ffmpeg|ffprobe|python|python3|pythonw|chrome-headless-shell|whisper|remotion|git)\.exe$' } | Sort-Object -Unique)
  if ($delta -gt 1.5 -or $work.Count) {
    [void]$skipped.Add(("  keep   {0} {1} started {2}: working right now (cpu +{3:N1}s {4})" -f $t.Name, $tid, $t.CreationDate.ToString('dd.MM HH:mm'), $delta, ($work -join ','))); continue
  }
  $go += $t
}

# top CPU over the same 6 s (6.0 = one full core busy)
$cpuByName = @{}
foreach ($id in $s3.Keys) { if ($s2.ContainsKey($id)) { $n = $s3[$id].Name; $cpuByName[$n] = [double]$cpuByName[$n] + (Cpu $s3[$id]) - (Cpu $s2[$id]) } }
"== top CPU over 6 s (seconds of CPU; 6.0 = one full core)"
$cpuByName.GetEnumerator() | Sort-Object Value -Descending | Select-Object -First 5 | ForEach-Object { "  {0,-24} {1,5:N1}" -f $_.Key, $_.Value }

$procCount = 0; $mb = 0.0
"== to close"
foreach ($t in $go) {
  $tmb = 0.0; $tn = 0
  foreach ($q in $trees[[int]$t.ProcessId]) { $tn++; if ($s3.ContainsKey([int]$q.ProcessId)) { $tmb += $s3[[int]$q.ProcessId].PrivMB } }
  $procCount += $tn; $mb += $tmb
  $kind = if ($t.Name -eq 'claude.exe') { 'session' } elseif ($servers -contains $t) { 'server ' } else { 'orphan ' }
  $what = if ($labels.ContainsKey([int]$t.ProcessId)) { $labels[[int]$t.ProcessId] } else { "pid $($t.ProcessId)" }
  "  close  {0} {1} started {2}  {3} procs {4:N1} GB" -f $kind, $what, $t.CreationDate.ToString('dd.MM HH:mm'), $tn, ($tmb/1024)
}
$nSess = @($go | Where-Object { $_.Name -eq 'claude.exe' }).Count
$nServ = @($go | Where-Object { $servers -contains $_ }).Count
$nOrph = $go.Count - $nSess - $nServ
"  total: $nSess sessions, $nServ dev servers, $nOrph orphans = $procCount processes, ~$([math]::Round($mb/1024,1)) GB (estimate)"
"== left open on purpose"
if ($skipped.Count) { $skipped } else { "  (none)" }

if (-not $Kill) { "== DRY RUN: nothing was closed. Run with -Kill to close."; exit 0 }
if ($go.Count -eq 0) { "== nothing to close"; exit 0 }

$closed = 0
foreach ($t in $go) {
  # PID still the same process? (start time must match)
  $now = Get-Process -Id ([int]$t.ProcessId)
  if (-not $now -or -not $now.StartTime -or [math]::Abs(($now.StartTime - $t.CreationDate).TotalSeconds) -gt 2) { continue }
  $null = & taskkill.exe /PID ([int]$t.ProcessId) /T /F 2>&1
  $closed++
}
Start-Sleep -Seconds 5
$m1 = Mem
"== after"
"  closed $closed of $($go.Count) roots"
"  RAM free: $($m0.FreeGB) -> $($m1.FreeGB) GB    commit: $($m0.CommitGB) -> $($m1.CommitGB) GB (of $($m1.CommitMaxGB))"
"== top memory after"
TopGroups 6
if (-not (Test-Path $logDir)) { New-Item -ItemType Directory -Force -Path $logDir | Out-Null }
Add-Content -Path $log -Encoding UTF8 -Value ("{0}  [/free-memory] sessions={1} servers={2} orphans={3} processes={4}  free {5}->{6}GB commit {7}->{8}GB  kept={9}" -f (Get-Date -Format 'yyyy-MM-dd HH:mm'), $nSess, $nServ, $nOrph, $procCount, $m0.FreeGB, $m1.FreeGB, $m0.CommitGB, $m1.CommitGB, $skipped.Count)
exit 0
