# NAS backup engine. Written and kept up to date by the "NAS 備份排程" app.
# Do not edit by hand: the app overwrites this file when it starts.
param(
    [string]$Action = 'Status',
    [string]$JobId  = '',
    [int]$Lines     = 80,
    [switch]$Force
)

$ErrorActionPreference = 'Stop'
try { [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false) } catch {}

$Root       = $PSScriptRoot
$ConfigPath = Join-Path $Root 'config.json'
$LogDir     = Join-Path $Root 'logs'
$StatusDir  = Join-Path $Root 'status'
$TaskPath   = '\NasBackup\'
$ResumeTask = 'NasBackup-ResumeAtLogon'
$DayNames   = @('Sunday','Monday','Tuesday','Wednesday','Thursday','Friday','Saturday')

function Read-Config {
    if (-not (Test-Path -LiteralPath $ConfigPath)) { return $null }
    return (Get-Content -LiteralPath $ConfigPath -Raw -Encoding UTF8 | ConvertFrom-Json)
}

function Get-Jobs {
    $cfg = Read-Config
    if ($null -eq $cfg -or $null -eq $cfg.jobs) { return @() }
    return @($cfg.jobs | Where-Object { $null -ne $_ })
}

function Get-TaskName([string]$id) { return "NasBackup_$id" }

function Assert-JobId([string]$id) {
    if ($id -notmatch '^[A-Za-z0-9_-]+$') { throw "Invalid job id: '$id'" }
}

# Each running backup holds a named mutex, so a job can never run twice at the same time.
function Get-LockName([string]$id) { return "Global\NasBackupJob_$id" }

function Test-JobRunning([string]$id) {
    $m = $null
    try { $m = [Threading.Mutex]::OpenExisting((Get-LockName $id)); return $true }
    catch { return $false }
    finally { if ($m) { $m.Dispose() } }
}

# 'running' in the status file while nothing holds the lock means the last run was cut short
# (shutdown, restart, power loss) and never wrote its result.
function Test-Interrupted([string]$id) {
    $sf = Join-Path $StatusDir "$id.json"
    if (-not (Test-Path -LiteralPath $sf)) { return $false }
    try { return ([string](Get-Content -LiteralPath $sf -Raw -Encoding UTF8 | ConvertFrom-Json).state -eq 'running') }
    catch { return $false }
}

function Get-Freq($job) {
    if ($job.freq) { return [string]$job.freq }
    return 'custom'
}

function ConvertTo-Date($text) {
    if ([string]::IsNullOrWhiteSpace([string]$text)) { return $null }
    try { return [datetime]::Parse([string]$text, [Globalization.CultureInfo]::InvariantCulture) } catch { return $null }
}

function Get-TimeOfDay($job) {
    $parts = ([string]$job.time).Split(':')
    return (New-TimeSpan -Hours ([int]$parts[0]) -Minutes ([int]$parts[1]))
}

# When the job last ran (end time if it finished, else start time).
function Get-LastRun([string]$id) {
    $sf = Join-Path $StatusDir "$id.json"
    if (-not (Test-Path -LiteralPath $sf)) { return $null }
    try {
        $s = Get-Content -LiteralPath $sf -Raw -Encoding UTF8 | ConvertFrom-Json
        $d = ConvertTo-Date $s.end
        if (-not $d) { $d = ConvertTo-Date $s.start }
        return $d
    } catch { return $null }
}

# The due date inside the month of $anyDate; a day the month lacks falls on its last day.
function Get-MonthDue([datetime]$anyDate, [int]$dom) {
    $dim = [datetime]::DaysInMonth($anyDate.Year, $anyDate.Month)
    return (New-Object datetime($anyDate.Year, $anyDate.Month, [Math]::Min($dom, $dim)))
}

function Get-MonthDay($job)  { return [Math]::Max(1, [Math]::Min(31, [int]$job.monthDay)) }
function Get-EveryDays($job) { return [Math]::Max(1, [int]$job.everyDays) }

# 'monthly' and 'afterDays' jobs wake up every day; this decides whether today is a backup day.
function Test-Due($job) {
    $freq = Get-Freq $job
    if ($freq -ne 'monthly' -and $freq -ne 'afterDays') { return $true }
    $today = (Get-Date).Date
    $last  = Get-LastRun $job.id

    if ($freq -eq 'afterDays') {
        if (-not $last) { return $true }
        return ($today -ge $last.Date.AddDays((Get-EveryDays $job)))
    }

    $dom = Get-MonthDay $job
    $due = Get-MonthDue $today $dom
    if ($today -eq $due) { return $true }
    if (-not $job.startWhenAvailable) { return $false }

    # Catch up a missed day: the latest due date must be newer than the last run or schedule change.
    $recent = $due
    if ($due -gt $today) { $recent = Get-MonthDue $today.AddMonths(-1) $dom }
    $baseline = $last
    $since = ConvertTo-Date $job.scheduleSince
    if ((-not $baseline) -or ($since -and $since -gt $baseline)) { $baseline = $since }
    if (-not $baseline) { return $false }
    return ($baseline.Date -lt $recent)
}

function Get-NextDue($job) {
    $now  = Get-Date
    $tod  = Get-TimeOfDay $job
    $slot = $now.Date + $tod
    if ($slot -le $now) { $slot = $slot.AddDays(1) }

    if ((Get-Freq $job) -eq 'afterDays') {
        $last = Get-LastRun $job.id
        if (-not $last) { return $slot }
        $c = $last.Date.AddDays((Get-EveryDays $job)) + $tod
        if ($c -le $now) { return $slot }
        return $c
    }

    $dom = Get-MonthDay $job
    $c = (Get-MonthDue $now.Date $dom) + $tod
    if ($c -le $now) { $c = (Get-MonthDue $now.Date.AddMonths(1) $dom) + $tod }
    return $c
}

function Sync-Tasks {
    $jobs = Get-Jobs
    $want = @{}
    foreach ($j in $jobs) { $want[(Get-TaskName $j.id)] = $true }
    $resumeJobs = @($jobs | Where-Object { $_.resumeUnfinished -ne $false })
    if ($resumeJobs.Count -gt 0) { $want[$ResumeTask] = $true }

    $existing = @(Get-ScheduledTask -TaskPath $TaskPath -ErrorAction SilentlyContinue)
    foreach ($t in $existing) {
        if (-not $want.ContainsKey($t.TaskName)) {
            Unregister-ScheduledTask -TaskName $t.TaskName -TaskPath $TaskPath -Confirm:$false
        }
    }

    foreach ($j in $jobs) {
        Assert-JobId $j.id
        # conhost --headless runs the engine with no window at all. Plain "-WindowStyle Hidden"
        # still pops up a window when Windows Terminal is the default terminal.
        $arg = "--headless powershell.exe -NoProfile -ExecutionPolicy Bypass -File `"$PSCommandPath`" -Action Run -JobId $($j.id)"
        $action   = New-ScheduledTaskAction -Execute 'conhost.exe' -Argument $arg
        $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
                        -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew
        if ($j.startWhenAvailable) { $settings.StartWhenAvailable = $true }
        $principal = New-ScheduledTaskPrincipal -UserId "$env:USERDOMAIN\$env:USERNAME" -LogonType Interactive -RunLevel Limited

        $params = @{
            TaskName  = (Get-TaskName $j.id)
            TaskPath  = $TaskPath
            Action    = $action
            Settings  = $settings
            Principal = $principal
            Force     = $true
        }

        if ($j.enabled) {
            $freq = Get-Freq $j
            if ($freq -eq 'custom') {
                $days = @(@($j.days) | Where-Object { $null -ne $_ } | ForEach-Object { $DayNames[[int]$_] })
                if ($days.Count -gt 0) {
                    $params.Trigger = New-ScheduledTaskTrigger -Weekly -DaysOfWeek $days -At ([string]$j.time)
                }
            } elseif ($freq -eq 'weekly' -or $freq -eq 'biweekly') {
                $first = (ConvertTo-Date $j.startDate)
                if (-not $first) { $first = (Get-Date) }
                $first = $first.Date + (Get-TimeOfDay $j)
                $interval = 1
                if ($freq -eq 'biweekly') { $interval = 2 }
                $params.Trigger = New-ScheduledTaskTrigger -Weekly -WeeksInterval $interval -DaysOfWeek $first.DayOfWeek -At $first
            } else {
                # monthly / afterDays: wake up daily, the engine decides whether today is due.
                $params.Trigger = New-ScheduledTaskTrigger -Daily -At ([string]$j.time)
            }
        }
        Register-ScheduledTask @params | Out-Null
    }

    # One extra task: shortly after sign-in, restart the backups that were cut short.
    if ($resumeJobs.Count -gt 0) {
        $me = "$env:USERDOMAIN\$env:USERNAME"
        $trigger = New-ScheduledTaskTrigger -AtLogOn -User $me
        $trigger.Delay = 'PT1M'
        $arg = "--headless powershell.exe -NoProfile -ExecutionPolicy Bypass -File `"$PSCommandPath`" -Action Resume"
        Register-ScheduledTask -TaskName $ResumeTask -TaskPath $TaskPath -Force `
            -Action (New-ScheduledTaskAction -Execute 'conhost.exe' -Argument $arg) `
            -Trigger $trigger `
            -Settings (New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -MultipleInstances IgnoreNew) `
            -Principal (New-ScheduledTaskPrincipal -UserId $me -LogonType Interactive -RunLevel Limited) | Out-Null
    }
}

# Restart every interrupted job through its own task, so status, Stop and the single-run rule keep working.
function Resume-Jobs {
    $started = @()
    foreach ($j in (Get-Jobs)) {
        if ($j.resumeUnfinished -eq $false) { continue }
        if ([string]$j.id -notmatch '^[A-Za-z0-9_-]+$') { continue }
        if (-not (Test-Interrupted $j.id)) { continue }
        if (Test-JobRunning $j.id) { continue }
        try {
            Set-Content -LiteralPath (Join-Path $StatusDir "$($j.id).resume") -Value '1'
            Start-ScheduledTask -TaskPath $TaskPath -TaskName (Get-TaskName $j.id)
            $started += [string]$j.id
        } catch {}
    }
    return @($started)
}

function Get-Status {
    $list = @()
    foreach ($j in (Get-Jobs)) {
        $o = [ordered]@{ id = $j.id; registered = $false; state = ''; nextRun = ''; lastRun = ''; last = $null }
        $t = Get-ScheduledTask -TaskName (Get-TaskName $j.id) -TaskPath $TaskPath -ErrorAction SilentlyContinue
        if ($t) {
            $o.registered = $true
            $o.state = "$($t.State)"
            $i = $t | Get-ScheduledTaskInfo
            if ($i.NextRunTime) { $o.nextRun = $i.NextRunTime.ToString('yyyy-MM-ddTHH:mm:ss') }
            if ($i.LastRunTime -and $i.LastRunTime.Year -gt 2000) { $o.lastRun = $i.LastRunTime.ToString('yyyy-MM-ddTHH:mm:ss') }
            $freq = Get-Freq $j
            if ($o.nextRun -and ($freq -eq 'monthly' -or $freq -eq 'afterDays')) {
                try { $o.nextRun = (Get-NextDue $j).ToString('yyyy-MM-ddTHH:mm:ss') } catch {}
            }
        }
        $sf = Join-Path $StatusDir "$($j.id).json"
        if (Test-Path -LiteralPath $sf) {
            try { $o.last = (Get-Content -LiteralPath $sf -Raw -Encoding UTF8 | ConvertFrom-Json) } catch {}
        }
        $list += [pscustomobject]$o
    }
    return [ordered]@{ ok = $true; jobs = @($list) }
}

# Token and chat id come from the app's settings; empty ones fall back to environment variables.
function Send-Telegram([string]$Message, [switch]$Strict) {
    $token = ''; $chat = ''
    $cfg = Read-Config
    if ($cfg -and $cfg.telegram) { $token = [string]$cfg.telegram.token; $chat = [string]$cfg.telegram.chatId }
    if ([string]::IsNullOrWhiteSpace($token)) { $token = $env:TELEGRAM_BOT_TOKEN }
    if ([string]::IsNullOrWhiteSpace($chat))  { $chat  = $env:TELEGRAM_CHAT_ID }
    if ([string]::IsNullOrWhiteSpace($token) -or [string]::IsNullOrWhiteSpace($chat)) {
        if ($Strict) { throw 'Bot Token or Chat ID is empty.' }
        return
    }
    if ($Message.Length -gt 3800) { $Message = $Message.Substring(0, 3800) + "`n...(truncated)" }
    try {
        [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
        Invoke-RestMethod -Uri "https://api.telegram.org/bot$($token.Trim())/sendMessage" -Method Post -Body @{ chat_id = $chat.Trim(); text = $Message } | Out-Null
    } catch {
        if ($Strict) {
            $code = ''
            try { $code = [int]$_.Exception.Response.StatusCode } catch {}
            if ($code -eq 401 -or $code -eq 404) { throw 'Telegram rejected the Bot Token.' }
            if ($code -eq 400 -or $code -eq 403) { throw 'Telegram rejected the Chat ID (wrong id, or the bot has not been started in that chat).' }
            throw "Could not reach Telegram ($code)."
        }
    }
}

function Get-TargetPath([string]$Source, [string]$Dest) {
    $full = [IO.Path]::GetFullPath($Source)
    $root = [IO.Path]::GetPathRoot($full)
    if ($root -match '^([A-Za-z]):') { $label = $Matches[1].ToUpper() }
    else { $label = ($root.Trim('\') -replace '[\\:]', '_') }
    $rel = $full.Substring($root.Length).Trim('\')
    $target = Join-Path $Dest $label
    if ($rel) { $target = Join-Path $target $rel; $src = $full.TrimEnd('\') } else { $src = $root }
    return @{ Source = $src; Target = $target; IsRoot = (-not $rel) }
}

function Invoke-Backup([string]$id, [bool]$forced) {
    Assert-JobId $id
    $mutex = New-Object Threading.Mutex($false, (Get-LockName $id))
    $got = $false
    try { $got = $mutex.WaitOne(0) } catch [Threading.AbandonedMutexException] { $got = $true }
    if (-not $got) { $mutex.Dispose(); return 'busy' }
    try { return (Invoke-BackupLocked $id $forced) }
    finally { try { $mutex.ReleaseMutex() } catch {}; $mutex.Dispose() }
}

function Invoke-BackupLocked([string]$id, [bool]$forced) {
    $cfg = Read-Config
    $job = Get-Jobs | Where-Object { $_.id -eq $id } | Select-Object -First 1
    if (-not $job) { throw "Job not found: $id" }

    # "Run now" from the app leaves a flag file, which skips the due check once.
    $flag = Join-Path $StatusDir "$id.force"
    if (Test-Path -LiteralPath $flag) { $forced = $true; Remove-Item -LiteralPath $flag -Force -ErrorAction SilentlyContinue }
    # The sign-in task leaves a resume flag. It only counts while the last run is still unfinished.
    $resumed = $false
    $rflag = Join-Path $StatusDir "$id.resume"
    if (Test-Path -LiteralPath $rflag) {
        Remove-Item -LiteralPath $rflag -Force -ErrorAction SilentlyContinue
        $resumed = (Test-Interrupted $id)
    }
    if ((-not $forced) -and (-not $resumed) -and (-not (Test-Due $job))) { return 'skipped' }

    foreach ($d in @($LogDir, $StatusDir)) {
        if (-not (Test-Path -LiteralPath $d)) { New-Item -ItemType Directory -Path $d -Force | Out-Null }
    }
    $log        = Join-Path $LogDir "$id.log"
    $statusFile = Join-Path $StatusDir "$id.json"
    $start      = Get-Date
    $problems   = New-Object System.Collections.Generic.List[string]
    $results    = @()

    ([ordered]@{ state = 'running'; start = $start.ToString('yyyy-MM-ddTHH:mm:ss'); resumed = $resumed } | ConvertTo-Json) |
        Set-Content -LiteralPath $statusFile -Encoding UTF8

    $threads = 8
    if ($job.threads) { $threads = [Math]::Max(1, [Math]::Min(128, [int]$job.threads)) }
    $dest = ([string]$job.dest).TrimEnd('\')

    # Right after sign-in the network may not be up yet: give the NAS a few minutes to appear.
    if ($resumed) {
        $deadline = (Get-Date).AddMinutes(5)
        while ((-not (Test-Path -LiteralPath $dest)) -and ((Get-Date) -lt $deadline)) { Start-Sleep -Seconds 15 }
    }

    if (-not (Test-Path -LiteralPath $dest)) {
        try { New-Item -ItemType Directory -Path $dest -Force | Out-Null } catch {}
    }

    if (-not (Test-Path -LiteralPath $dest)) {
        $problems.Add("Destination not reachable: $dest")
    } else {
        foreach ($source in @($job.sources)) {
            if ([string]::IsNullOrWhiteSpace($source)) { continue }
            try {
                if (-not (Test-Path -LiteralPath $source)) {
                    $problems.Add("Source missing or not mounted: $source")
                    continue
                }
                $count = @(Get-ChildItem -LiteralPath $source -Force -ErrorAction SilentlyContinue | Select-Object -First 5).Count
                if ($count -eq 0) {
                    $problems.Add("Source is empty, skipped to avoid a bad sync: $source")
                    continue
                }

                $p = Get-TargetPath $source $dest
                if (-not (Test-Path -LiteralPath $p.Target)) { New-Item -ItemType Directory -Path $p.Target -Force | Out-Null }

                $xd = @('System Volume Information', '$RECYCLE.BIN') + @(@($job.excludeDirs) | Where-Object { -not [string]::IsNullOrWhiteSpace($_) })
                $rcArgs = @($p.Source, $p.Target, '/E', '/XO', '/FFT', '/Z', '/XJ', "/MT:$threads", '/R:1', '/W:1', '/XD') + $xd +
                          @('/XF', 'DumpStack.log', 'DumpStack.log.tmp', '/NFL', '/NDL', '/NP', "/LOG+:$log")
                & robocopy.exe @rcArgs | Out-Null
                $rc = $LASTEXITCODE

                # Copying a drive root makes robocopy mark the target folder hidden+system; undo that.
                if ($p.IsRoot) { & attrib.exe -s -h $p.Target | Out-Null }

                $results += [pscustomobject]@{ source = $source; target = $p.Target; code = $rc }
                if ($rc -ge 8) { $problems.Add("Robocopy failed (code $rc): $source") }
            } catch {
                $problems.Add("Backup failed for ${source}: $($_.Exception.Message)")
            }
        }
    }

    $tail = ''
    if (Test-Path -LiteralPath $log) {
        try { $tail = (Get-Content -LiteralPath $log -Tail 30 -Encoding Default| Out-String).Trim() } catch {}
    }
    $end = Get-Date
    $ok  = ($problems.Count -eq 0)

    ([ordered]@{
        state    = 'done'
        ok       = $ok
        resumed  = $resumed
        start    = $start.ToString('yyyy-MM-ddTHH:mm:ss')
        end      = $end.ToString('yyyy-MM-ddTHH:mm:ss')
        problems = @($problems)
        results  = @($results)
        tail     = $tail
    } | ConvertTo-Json -Depth 6) | Set-Content -LiteralPath $statusFile -Encoding UTF8

    if ((-not $ok) -or $cfg.notifyAlways) {
        $head = 'NAS backup finished.'
        if (-not $ok) { $head = 'NAS backup has problems.' }
        $probText = 'None'
        if (-not $ok) { $probText = ($problems -join "`n") }
        Send-Telegram ("$head`nJob: $($job.name)`nDest: $dest`nTime: $start -> $end`n`n== Problems ==`n$probText`n`n== Log ==`n$tail")
    }

    # A resumed run starts when the user has just signed in, so it never shuts the PC down.
    if ($job.shutdownAfter -and (-not $resumed)) { & shutdown.exe /s /t 60 /c "NAS backup '$($job.name)' finished. Run 'shutdown /a' to cancel." | Out-Null }
    return 'done'
}

$result = $null
try {
    switch ($Action) {
        'Run'    { $outcome = Invoke-Backup $JobId ([bool]$Force); $result = @{ ok = $true; outcome = "$outcome" } }
        'Sync'   { Sync-Tasks; $result = Get-Status }
        'Status' { $result = Get-Status }
        'Log'    { Assert-JobId $JobId
                   # Read-only: the end of the job's robocopy log, plus its most recent error lines.
                   $log = Join-Path $LogDir "$JobId.log"
                   $tail = ''; $errs = ''
                   if (Test-Path -LiteralPath $log) {
                       $n = [Math]::Max(20, [Math]::Min(300, $Lines))
                       $recent = @(Get-Content -LiteralPath $log -Tail 4000 -Encoding Default)
                       $tail = (@($recent | Select-Object -Last $n) -join "`n")
                       $found = New-Object System.Collections.Generic.List[string]
                       for ($i = 0; $i -lt $recent.Count; $i++) {
                           if ($recent[$i] -match '\s\d+\s+\(0x[0-9A-Fa-f]{8}\)') {
                               $found.Add($recent[$i])
                               if ($i + 1 -lt $recent.Count) { $found.Add($recent[$i + 1]) }
                           }
                       }
                       $errs = (@($found | Select-Object -Last 60) -join "`n")
                   }
                   $result = @{ ok = $true; exists = (Test-Path -LiteralPath $log); tail = $tail; errors = $errs } }
        'TestNotify' { Send-Telegram "NAS backup: test message from $env:COMPUTERNAME. Notifications are working." -Strict; $result = @{ ok = $true } }
        'Resume' { $result = @{ ok = $true; resumed = @(Resume-Jobs) } }
        'Start'  { Assert-JobId $JobId
                   if (Test-JobRunning $JobId) { throw 'This job is already running.' }
                   if (-not (Test-Path -LiteralPath $StatusDir)) { New-Item -ItemType Directory -Path $StatusDir -Force | Out-Null }
                   Set-Content -LiteralPath (Join-Path $StatusDir "$JobId.force") -Value '1'
                   Start-ScheduledTask -TaskPath $TaskPath -TaskName (Get-TaskName $JobId); $result = @{ ok = $true } }
        'Stop'   { Assert-JobId $JobId
                   Stop-ScheduledTask -TaskPath $TaskPath -TaskName (Get-TaskName $JobId) -ErrorAction SilentlyContinue
                   # Stopping the task can leave the engine and robocopy running. End this job's engine first
                   # (so it cannot start the next folder), then the copies that belong to it (matched by its log file).
                   $killed = 0
                   $runArg = "-Action Run -JobId $JobId"
                   Get-CimInstance Win32_Process -Filter "Name='powershell.exe'" | Where-Object {
                       $_.ProcessId -ne $PID -and $_.CommandLine -and $_.CommandLine.Contains($PSCommandPath) -and $_.CommandLine.TrimEnd().EndsWith($runArg)
                   } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue; $killed++ }
                   $needle = "\logs\$JobId.log"
                   Get-CimInstance Win32_Process -Filter "Name='Robocopy.exe'" | Where-Object { $_.CommandLine -and $_.CommandLine.Contains($needle) } | ForEach-Object {
                       Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue; $killed++
                   }
                   $sf = Join-Path $StatusDir "$JobId.json"
                   $startText = ''
                   try { $startText = [string](Get-Content -LiteralPath $sf -Raw -Encoding UTF8 | ConvertFrom-Json).start } catch {}
                   if (Test-Path -LiteralPath $StatusDir) {
                       ([ordered]@{ state = 'done'; ok = $false; start = $startText; end = (Get-Date).ToString('yyyy-MM-ddTHH:mm:ss')
                                    problems = @('Stopped by user before the backup finished.'); results = @(); tail = '' } | ConvertTo-Json -Depth 4) |
                           Set-Content -LiteralPath $sf -Encoding UTF8
                   }
                   $result = @{ ok = $true; killed = $killed } }
        default  { throw "Unknown action: $Action" }
    }
} catch {
    $result = @{ ok = $false; error = "$($_.Exception.Message)" }
}
$result | ConvertTo-Json -Depth 8 -Compress
