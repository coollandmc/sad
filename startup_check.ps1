$logFile = "$PSScriptRoot\startup_check.log"
$configFile = "$PSScriptRoot\config.json"
$updateScript = "$PSScriptRoot\daily_update.ps1"

function Log {
    param([string]$msg)
    $timestamp = Get-Date -Format "yyyy-MM-dd HH:mm:ss"
    "$timestamp - $msg" | Out-File -FilePath $logFile -Append
}

Log "System Startup Check Initiated."

if (Test-Path $configFile) {
    try {
        $jsonContent = Get-Content $configFile -Raw
        $json = $jsonContent | ConvertFrom-Json
        
        # Determine last run time
        $lastRunTime = $null
        
        if ($json.PSObject.Properties['last_run_timestamp']) {
            $lastRunTime = [DateTime]::Parse($json.last_run_timestamp, $null, [System.Globalization.DateTimeStyles]::RoundtripKind)
            Log "Found precise timestamp: $($lastRunTime.ToString('yyyy-MM-dd HH:mm:ss'))"
        } elseif ($json.PSObject.Properties['last_run']) {
            # Fallback to date-only (assume 00:00:00 of that day)
            $lastRunTime = [DateTime]::ParseExact($json.last_run, "yyyy-MM-dd", $null)
            Log "Found legacy date only: $($lastRunTime.ToString('yyyy-MM-dd')) (Assuming 00:00)"
        } else {
            Log "No last_run record found. Treating as never run."
            $lastRunTime = [DateTime]::MinValue
        }
        
        # Calculate threshold: Yesterday 21:00:00
        # "Yesterday" relative to NOW
        $now = Get-Date
        $yesterday = $now.Date.AddDays(-1)
        $threshold = $yesterday.AddHours(21) # Yesterday 21:00
        
        Log "Threshold (Yesterday 21:00): $($threshold.ToString('yyyy-MM-dd HH:mm:ss'))"
        
        if ($lastRunTime -lt $threshold) {
            Log "Last run ($($lastRunTime.ToString('yyyy-MM-dd HH:mm:ss'))) is older than threshold. Missed yesterday's 21:00 run."
            Log "Triggering catch-up execution..."
            
            # Run daily_update.ps1 silently
            # Note: daily_update.ps1 handles daemon restart and scrape trigger
            Start-Process "powershell.exe" -ArgumentList "-ExecutionPolicy Bypass -File `"$updateScript`"" -WindowStyle Hidden
        } else {
            Log "Last run ($($lastRunTime.ToString('yyyy-MM-dd HH:mm:ss'))) satisfies the threshold. No action required."
        }
        
    } catch {
        Log "Error processing config or dates: $_"
    }
} else {
    Log "Config file not found ($configFile). Skipping check."
}
