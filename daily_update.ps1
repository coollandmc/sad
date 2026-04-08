$logFile = "$PSScriptRoot\daily_update.log"
$projectDir = $PSScriptRoot

function Log {
    param([string]$msg)
    $timestamp = Get-Date -Format "yyyy-MM-dd HH:mm:ss"
    "$timestamp - $msg" | Out-File -FilePath $logFile -Append
}

Log "Starting daily update task."
Set-Location $projectDir

# 1. Git Pull
Log "Pulling latest code from GitHub..."
try {
    # Stash local changes to prevent conflicts
    $stashOut = git stash 2>&1
    Log "Stash: $stashOut"
    
    $gitOutput = git pull 2>&1
    Log "Git Output: $gitOutput"
    
    # Restore changes (if any were stashed)
    if ($stashOut -notmatch "No local changes to save") {
        $popOut = git stash pop 2>&1
        Log "Stash Pop: $popOut"
    }
} catch {
    Log "Error pulling code: $_"
}

# 2. NPM Install
Log "Checking dependencies..."
try {
    $npmOutput = npm install --production 2>&1
    Log "NPM Output: $npmOutput"
} catch {
    Log "Error installing dependencies: $_"
}

# 3. Check if Daemon is running
$daemonRunning = $false
try {
    $response = Invoke-WebRequest -Uri "http://localhost:3000/api/status" -Method Get -UseBasicParsing -ErrorAction Stop
    if ($response.StatusCode -eq 200) {
        $daemonRunning = $true
        Log "Daemon is currently running."
    }
} catch {
    Log "Daemon not responding or not running (Error: $_)."
}

# 4. Restart/Start Daemon
if ($daemonRunning) {
    Log "Stopping existing daemon to apply updates..."
    # Find process listening on port 3000
    $netStat = Get-NetTCPConnection -LocalPort 3000 -ErrorAction SilentlyContinue
    if ($netStat) {
        $procId = $netStat.OwningProcess
        Log "Killing process ID $procId"
        Stop-Process -Id $procId -Force -ErrorAction SilentlyContinue
    }
}

Start-Sleep -Seconds 3

Log "Starting daemon..."
try {
    Start-Process "node" -ArgumentList "daemon.js" -WorkingDirectory $projectDir -WindowStyle Minimized
    Log "Daemon process started."
} catch {
    Log "Failed to start daemon process: $_"
    exit 1
}

# 5. Wait for startup
Log "Waiting for daemon startup..."
$retries = 15
$started = $false
while ($retries -gt 0) {
    try {
        $res = Invoke-WebRequest -Uri "http://localhost:3000/api/status" -Method Get -UseBasicParsing -ErrorAction Stop
        if ($res.StatusCode -eq 200) {
            Log "Daemon is up and reachable."
            $started = $true
            break
        }
    } catch {
        Start-Sleep -Seconds 2
        $retries--
    }
}

if (-not $started) {
    Log "Daemon failed to start within timeout."
    exit 1
}

# 6. Trigger Scrape
Log "Triggering daily scrape..."
try {
    $response = Invoke-WebRequest -Uri "http://localhost:3000/api/run" -Method Post -Body '{"initiator":"DAILY_SCHEDULE"}' -ContentType "application/json" -UseBasicParsing
    Log "Scrape triggered. Response: $($response.Content)"
} catch {
    Log "Failed to trigger scrape: $_"
}

Log "Daily update task completed."
