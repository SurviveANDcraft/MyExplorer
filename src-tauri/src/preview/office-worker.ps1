# MyExplorer Office → PDF worker. Reads "kind<TAB>in<TAB>out" lines, answers "OK" or "ERR <message>".
# Keeps PowerPoint / Word automation alive between jobs; quits the ones it started after idling.
$ErrorActionPreference = 'Stop'
$ppt = $null; $word = $null; $pptOurs = $false
$stdin = [Console]::In
function Reply($s) { [Console]::Out.WriteLine($s); [Console]::Out.Flush() }
function Release {
  if ($word) { try { $word.Quit(0) } catch {} ; $script:word = $null }
  if ($ppt -and $pptOurs) { try { if ($ppt.Presentations.Count -eq 0) { $ppt.Quit() } } catch {} }
  $script:ppt = $null
  [GC]::Collect(); [GC]::WaitForPendingFinalizers()
}
while ($true) {
  $task = $stdin.ReadLineAsync()
  # Idle for 90 s: let go of Office so it doesn't sit in memory.
  if (-not $task.Wait(90000)) { Release; $task.Wait() | Out-Null }
  $line = $task.Result
  if ($null -eq $line) { break }
  $kind, $in, $out = $line -split "`t"
  try {
    if ($kind -eq 'ppt') {
      if (-not $ppt) {
        $script:pptOurs = -not (Get-Process POWERPNT -ErrorAction SilentlyContinue)
        $script:ppt = New-Object -ComObject PowerPoint.Application
        try { $ppt.AutomationSecurity = 3 } catch {}
        try { $ppt.DisplayAlerts = 1 } catch {}
      }
      # "::pw::" supplies a dummy password, so protected decks fail instead of prompting.
      $p = $ppt.Presentations.Open("$($in)::mx-no-password::", -1, 0, 0)
      try { $p.SaveAs($out, 32) } finally { $p.Close() }
    } else {
      if (-not $word) {
        $script:word = New-Object -ComObject Word.Application
        $word.Visible = $false
        $word.DisplayAlerts = 0
        try { $word.AutomationSecurity = 3 } catch {}
      }
      $d = $word.Documents.Open($in, $false, $true, $false, 'mx-no-password', 'mx-no-password', $true)
      try { $d.ExportAsFixedFormat($out, 17) } finally { $d.Close(0) }
    }
    Reply 'OK'
  } catch {
    Reply ('ERR ' + ($_.Exception.Message -replace '[\r\n]+', ' '))
  }
}
Release
