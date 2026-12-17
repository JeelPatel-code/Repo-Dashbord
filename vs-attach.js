// Attaches Visual Studio's debugger to a project started from the Run tab, so breakpoints set there are hit.
// Visual Studio is driven through its automation interface (EnvDTE), from PowerShell.
'use strict';

const { execFile } = require('child_process');

// Waits for the app started by RD_ROOT, picks the Visual Studio that has a solution of RD_FOLDER open
// (the one closest to RD_PROJECT), attaches it, and prints one line of JSON.
const SCRIPT = `
$ErrorActionPreference = 'Stop'
function Send-Result($r) { $r | ConvertTo-Json -Compress; exit }
$root = [int]$env:RD_ROOT
$exe = $env:RD_APP + '.exe'
$dll = '*' + $env:RD_APP + '.dll*'
$until = (Get-Date).AddSeconds([int]$env:RD_WAIT)
$target = 0
while (-not $target) {
  foreach ($p in Get-CimInstance Win32_Process -Filter "Name='$exe' OR Name='dotnet.exe'") {
    if ($p.Name -ne $exe -and $p.CommandLine -notlike $dll) { continue }
    $up = $p
    for ($n = 0; $up -and $n -lt 5; $n++) {
      if ($up.ProcessId -eq $root) { $target = $p.ProcessId; break }
      $up = Get-CimInstance Win32_Process -Filter "ProcessId=$($up.ParentProcessId)"
    }
    if ($target) { break }
  }
  if ($target) { break }
  if (-not (Get-Process -Id $root -ErrorAction SilentlyContinue)) { Send-Result @{ reason = 'exited' } }
  if ((Get-Date) -gt $until) { Send-Result @{ reason = 'no-app' } }
  Start-Sleep -Milliseconds 700
}

Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Runtime.InteropServices.ComTypes;
public static class Rot {
  [DllImport("ole32.dll")] static extern int GetRunningObjectTable(int reserved, out IRunningObjectTable table);
  [DllImport("ole32.dll")] static extern int CreateBindCtx(int reserved, out IBindCtx context);
  public static List<object> VisualStudios() {
    var found = new List<object>();
    IRunningObjectTable table; GetRunningObjectTable(0, out table);
    IEnumMoniker all; table.EnumRunning(out all);
    var one = new IMoniker[1];
    while (all.Next(1, one, IntPtr.Zero) == 0) {
      try {
        IBindCtx context; CreateBindCtx(0, out context);
        string name; one[0].GetDisplayName(context, null, out name);
        object o;
        if (name.StartsWith("!VisualStudio.DTE.") && table.GetObject(one[0], out o) == 0) found.Add(o);
      } catch { }
    }
    return found;
  }
}
'@

$folder = [IO.Path]::GetFullPath($env:RD_FOLDER).TrimEnd('\\') + '\\'
$project = [IO.Path]::GetFullPath($env:RD_PROJECT).TrimEnd('\\') + '\\'
$open = @(); $best = $null; $bestSln = ''; $bestLen = -1
foreach ($dte in [Rot]::VisualStudios()) {
  $sln = ''
  for ($i = 0; $i -lt 10; $i++) { try { $sln = [string]$dte.Solution.FullName; break } catch { Start-Sleep -Milliseconds 500 } }
  if (-not $sln) { continue }
  $open += $sln
  $dir = $(if (Test-Path -LiteralPath $sln -PathType Container) { $sln } else { [IO.Path]::GetDirectoryName($sln) }).TrimEnd('\\') + '\\'
  if (-not $dir.StartsWith($folder, [StringComparison]::OrdinalIgnoreCase)) { continue }
  $len = $(if ($project.StartsWith($dir, [StringComparison]::OrdinalIgnoreCase)) { $dir.Length } else { 0 })
  if ($len -gt $bestLen) { $best = $dte; $bestSln = $sln; $bestLen = $len }
}
if (-not $best) {
  if ($open.Count) { Send-Result @{ reason = 'other-solution'; open = $open } }
  if (Get-Process devenv -ErrorAction SilentlyContinue) { Send-Result @{ reason = 'unreachable' } }
  Send-Result @{ reason = 'no-vs' }
}
$last = ''
for ($i = 0; $i -lt 20; $i++) {
  try {
    foreach ($d in $best.Debugger.DebuggedProcesses) { if ($d.ProcessID -eq $target) { Send-Result @{ ok = $true; solution = $bestSln; pid = $target } } }
    foreach ($p in $best.Debugger.LocalProcesses) { if ($p.ProcessID -eq $target) { $p.Attach(); Send-Result @{ ok = $true; solution = $bestSln; pid = $target } } }
    $last = 'Visual Studio does not list the process yet.'
  } catch { $last = $_.Exception.Message }
  Start-Sleep -Seconds 1
}
Send-Result @{ reason = 'failed'; detail = $last }
`;

const AGAIN = 'Then click 🐞 Debug.';
const baseName = (p) => String(p).split(/[\\/]/).pop();
function describe(r) {
  if (r.ok) return `🐞 Visual Studio debugger attached (${baseName(r.solution)}). Your breakpoints are active.`;
  const why = {
    'no-vs': `Visual Studio is not open. Open this folder's solution in it. ${AGAIN}`,
    'other-solution': `Visual Studio has another folder open (${[].concat(r.open || []).join(', ')}). Open this folder's solution. ${AGAIN}`,
    unreachable: `Visual Studio is running but cannot be reached: it has no solution open, or it runs as administrator and the dashboard does not. ${AGAIN}`,
    'no-app': `The app did not start yet. ${AGAIN}`,
    exited: 'The project stopped before the debugger could attach.',
  }[r.reason];
  return `🐞 Debugger not attached. ${why || `${r.detail || 'Visual Studio did not respond.'} ${AGAIN}`}`;
}

// assembly comes from a project file and goes into a process query, so only plain names are accepted.
function attach({ rootPid, assembly, folder, project, waitSeconds }) {
  if (!/^[\w .-]+$/.test(assembly)) return Promise.resolve({ ok: false, reason: 'failed', message: describe({ detail: 'Unusual assembly name.' }) });
  const env = { ...process.env, RD_ROOT: String(rootPid), RD_APP: assembly, RD_FOLDER: folder, RD_PROJECT: project, RD_WAIT: String(waitSeconds) };
  return new Promise((resolve) => {
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', SCRIPT], { env, windowsHide: true, timeout: (waitSeconds + 90) * 1000 }, (err, out, errOut) => {
      let r;
      try { r = JSON.parse(String(out).trim().split(/\r?\n/).pop()); }
      catch { r = { reason: 'failed', detail: String(errOut || err?.message || '').trim().split('\n')[0] }; }
      resolve({ ...r, ok: !!r.ok, message: describe(r) });
    });
  });
}

module.exports = { attach, describe };
