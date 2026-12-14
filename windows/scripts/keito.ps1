<#
.SYNOPSIS
  Drive the running Keito Notch from a terminal or from Claude: status, start, log, stop, edit.

.DESCRIPTION
  Hands the command to the running app (keito-notch.exe --remote ...), which books it with the same ticket
  rules as its form (same ticket as before -> same project; your ticket rules from Settings -> Jira, e.g.
  CSD -> Service Desk with the customer as task) and shows the usual toast with Undo. Prints one JSON line: {"ok":..,"message":..,...}.
  'start' stops a running timer (the message names it). When a ruled ticket's customer doesn't settle the task,
  the refusal names Jira's customer and the closest tasks; pass -Task and the app remembers it for that customer.
  'edit <id> <duration>' changes only the duration of one stopped entry, by the form's rules (not a running
  timer, not an approved or invoiced entry, less than 24 hours); the reply has the before and after, the notch
  offers Undo. 'status' and 'stop' give the entry id.

  Exit codes: 0 done · 1 refused (the message says why; nothing was booked) · 2 no answer from the app
  (outcome unknown: run 'status' before trying again, don't just repeat a 'log').

  Installed next to the app (%LOCALAPPDATA%\Keito Notch\keito.ps1). Source: windows/scripts/keito.ps1;
  the app side is src-tauri/src/remote.rs and src/lib/remote.ts.

.EXAMPLE
  keito.ps1 status
  keito.ps1 start CSD-1234
  keito.ps1 log CSD-1234 30m -Notes "Printer offline" -Date yesterday
  keito.ps1 log -Project "Rollout" -Task "Development" -Duration 1h30
  keito.ps1 stop
  keito.ps1 edit 123456789 8h
  keito.ps1 install-skill
  keito.ps1 install-skill -SkillsDir C:\work\.claude\skills
#>
[CmdletBinding()]
param(
  [Parameter(Mandatory, Position = 0)]
  [ValidateSet('status', 'start', 'log', 'stop', 'edit', 'install-skill')]
  [string]$Command,
  # Jira key (CSD-1234) or link; for edit: the entry id.
  [Parameter(Position = 1)][string]$Ticket,
  # 30m, 1h, 1h30, 1.5h, 1:30 (log and edit).
  [Parameter(Position = 2)][string]$Duration,
  # YYYY-MM-DD, today or yesterday (log only; default today).
  [string]$Date,
  [string]$Notes,
  # By name, when the ticket rules don't know the project or task (or you want another).
  [string]$Project,
  [string]$Task,
  [int]$TimeoutSec = 30,
  # install-skill: the skills folder to link into (default ~/.claude/skills).
  [string]$SkillsDir,
  # Print the request instead of sending it.
  [switch]$DryRun
)

$ErrorActionPreference = 'Stop'
# The reply carries client and task names with accents; the console default (e.g. ibm850) would mangle
# them for whoever reads stdout (Claude, a pipe).
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)

function Out-Reply([hashtable]$Reply, [int]$Code) {
  $Reply | ConvertTo-Json -Compress
  exit $Code
}

if ($Command -eq 'install-skill') {
  # Claude Code reads skills from <dir>/<name>/SKILL.md: ~/.claude/skills for every session, or a project's
  # .claude/skills (-SkillsDir) for the sessions started under that folder. A junction (no admin rights
  # needed, unlike a symlink) to the copy installed with the app, so the skill updates with the app.
  $source = Join-Path $PSScriptRoot 'claude-skill'
  if (-not (Test-Path (Join-Path $source 'SKILL.md'))) { $source = Join-Path $PSScriptRoot '..\claude-skill\keito' }
  if (-not (Test-Path (Join-Path $source 'SKILL.md'))) { Out-Reply @{ ok = $false; message = "SKILL.md not found next to $PSCommandPath" } 1 }
  $dir = if ($SkillsDir) { $SkillsDir } else { Join-Path $HOME '.claude\skills' }
  $target = Join-Path $dir 'keito'
  if (Test-Path $target) {
    $item = Get-Item -Force $target
    if ($item.LinkType -ne 'Junction') { Out-Reply @{ ok = $false; message = "$target already exists and isn't a link; leaving it alone" } 1 }
    $item.Delete()
  }
  New-Item -ItemType Directory -Force -Path $dir | Out-Null
  $source = (Resolve-Path $source).Path
  New-Item -ItemType Junction -Path $target -Target $source | Out-Null
  Out-Reply @{ ok = $true; message = "Skill linked: $target -> $source. New Claude Code sessions there know 'keito'." } 0
}

$id = [guid]::NewGuid().ToString('D').ToLowerInvariant()
$request = [ordered]@{ id = $id; verb = $Command }
foreach ($name in 'Ticket', 'Duration', 'Date', 'Notes', 'Project', 'Task') {
  $value = Get-Variable -Name $name -ValueOnly
  if ($value) { $request[$name.ToLowerInvariant()] = $value }
}
# edit's first argument is the entry id, not a ticket.
if ($Command -eq 'edit' -and $request.Contains('ticket')) {
  $request['entry'] = $request['ticket']
  $request.Remove('ticket')
}
$json = $request | ConvertTo-Json -Compress
if ($DryRun) { $json; exit 0 }

$exe = if ($env:KEITO_NOTCH_EXE) { $env:KEITO_NOTCH_EXE } else { Join-Path $env:LOCALAPPDATA 'Keito Notch\keito-notch.exe' }
if (-not (Test-Path $exe)) { Out-Reply @{ ok = $false; message = "Keito Notch is not installed here ($exe)" } 2 }

$dir = Join-Path $env:LOCALAPPDATA 'ai.keito.notch\remote'
$file = Join-Path $dir "$id.json"
# Answers nobody collected (a script that gave up) don't pile up.
Get-ChildItem -Path $dir -Filter '*.json*' -ErrorAction SilentlyContinue |
  Where-Object LastWriteTime -lt (Get-Date).AddHours(-1) | Remove-Item -ErrorAction SilentlyContinue

# base64url, so quotes and non-ASCII notes survive the command line untouched.
$b64 = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($json)).TrimEnd('=').Replace('+', '-').Replace('/', '_')
$wasRunning = [bool](Get-Process -Name 'keito-notch' -ErrorAction SilentlyContinue)
Start-Process -FilePath $exe -ArgumentList '--remote', $b64
# A cold start first loads Keito (and the ticket history) before it answers.
$wait = if ($wasRunning) { $TimeoutSec } else { $TimeoutSec + 30 }
$deadline = (Get-Date).AddSeconds($wait)
while ((Get-Date) -lt $deadline) {
  if (Test-Path $file) {
    $text = (Get-Content -Raw -Encoding utf8 -Path $file).Trim()
    Remove-Item -Path $file -ErrorAction SilentlyContinue
    $text
    $reply = $text | ConvertFrom-Json
    exit $(if ($reply.ok) { 0 } else { 1 })
  }
  Start-Sleep -Milliseconds 200
}
Out-Reply @{ ok = $false; message = "No answer from Keito Notch within $wait s. Outcome unknown: run 'keito.ps1 status' before trying again." } 2
