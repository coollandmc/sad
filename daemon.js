const express = require('express');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const open = require('open');
const bodyParser = require('body-parser');
const { startBot, sendWebhookUpdate } = require('./discord_utils');

const app = express();
const PORT = 3000;
const CONFIG_PATH = path.join(__dirname, 'config.json');
const LOG_FILE = path.join(__dirname, 'daemon.log');

// Middleware
app.use(bodyParser.json());
app.use(express.static('public'));

// Serve Dashboard at Root
app.get('/', (req, res) => {
    res.sendFile(path.join(__dirname, 'public', 'dashboard.html'));
});

// --- STATE MANAGEMENT ---
const STATE = {
    IDLE: 'IDLE',
    RUNNING: 'RUNNING',
    QUEUED: 'QUEUED',
    CANCELLING: 'CANCELLING'
};

let systemState = STATE.IDLE;
let currentJob = null; // { id, initiator, startTime, process, promiseResolve, promiseReject }
let jobQueue = []; // Array of { id, initiator, resolve, reject }
let manualRunTimestamps = []; // For rate limiting
let executionHistory = []; // { id, initiator, startTime, duration, status, error }

// --- HELPERS ---

function getConfig() {
    if (!fs.existsSync(CONFIG_PATH)) return {};
    return JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
}

function saveConfig(config) {
    fs.writeFileSync(CONFIG_PATH, JSON.stringify(config, null, 2));
}

function log(message, initiator = 'SYSTEM', status = 'INFO') {
    const timestamp = new Date().toISOString();
    const line = `[${timestamp}] [${initiator}] [${status}] ${message}`;
    console.log(line);
    fs.appendFileSync(LOG_FILE, line + '\n');
}

function getLogs() {
    if (!fs.existsSync(LOG_FILE)) return "";
    const content = fs.readFileSync(LOG_FILE, 'utf8');
    const lines = content.split('\n');
    return lines.slice(-200).join('\n');
}

function validateSystem() {
    if (!fs.existsSync(path.join(__dirname, 'scraper.js'))) {
        throw new Error('scraper.js file not found.');
    }
    // Could add network check here
    return true;
}

function checkRateLimit() {
    const config = getConfig();
    const limit = config.max_manual_runs_per_hour || 5;
    const now = Date.now();
    // Filter timestamps older than 1 hour
    manualRunTimestamps = manualRunTimestamps.filter(t => now - t < 60 * 60 * 1000);
    
    if (manualRunTimestamps.length >= limit) {
        throw new Error(`Rate limit exceeded. Max ${limit} manual runs per hour.`);
    }
}

// --- EXECUTION ENGINE ---

function processQueue() {
    if (systemState === STATE.RUNNING || systemState === STATE.CANCELLING) return;
    if (jobQueue.length === 0) {
        systemState = STATE.IDLE;
        return;
    }

    const nextJob = jobQueue.shift();
    executeScraper(nextJob.initiator, nextJob.resolve, nextJob.reject);
}

function queueJob(initiator) {
    return new Promise((resolve, reject) => {
        // Validation
        try {
            validateSystem();
            if (initiator === 'MANUAL') {
                checkRateLimit();
                manualRunTimestamps.push(Date.now());
            }
        } catch (err) {
            return reject(err.message);
        }

        // Check if we can run immediately
        if (systemState === STATE.IDLE) {
            executeScraper(initiator, resolve, reject);
        } else {
            // Queue it
            if (jobQueue.length >= 3) { // Hard limit on queue size
                return reject('Queue is full (max 3 pending jobs).');
            }
            jobQueue.push({ initiator, resolve, reject });
            log(`Job queued. Position: ${jobQueue.length}`, initiator, 'QUEUED');
        }
    });
}

function executeScraper(initiator, resolve, reject) {
    systemState = STATE.RUNNING;
    const startTime = Date.now();
    const jobId = `${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;
    
    log('Starting scraper execution...', initiator, 'START');

    const child = spawn('node', ['scraper.js'], {
        cwd: __dirname,
        shell: true
    });

    currentJob = {
        id: jobId,
        initiator,
        startTime,
        process: child,
        resolve,
        reject
    };

    let stdoutData = '';
    let stderrData = '';

    child.stdout.on('data', (data) => {
        const str = data.toString();
        stdoutData += str;
        // Optional: Real-time logging of interesting lines?
        // console.log(`[Scraper] ${str.trim()}`);
    });

    child.stderr.on('data', (data) => {
        stderrData += data.toString();
    });

    child.on('close', (code) => {
        const duration = Date.now() - startTime;
        const success = code === 0;
        
        // Log history
        executionHistory.push({
            id: jobId,
            initiator,
            startTime: new Date(startTime).toISOString(),
            duration,
            status: success ? 'SUCCESS' : 'FAILED',
            error: success ? null : stderrData || 'Unknown error'
        });
        // Keep history manageable
        if (executionHistory.length > 50) executionHistory.shift();

        if (success) {
            log(`Scraper finished successfully in ${duration}ms`, initiator, 'SUCCESS');
            
            // Post-processing
            const config = getConfig();
            config.last_run = new Date().toISOString().split('T')[0];
            saveConfig(config);

            try {
                const townsData = JSON.parse(fs.readFileSync('towns.json', 'utf8')).towns;
                sendWebhookUpdate(townsData);
            } catch (e) {
                log(`Webhook trigger failed: ${e.message}`, initiator, 'ERROR');
            }

            if (currentJob && currentJob.resolve) currentJob.resolve('Scrape completed');
        } else {
            log(`Scraper failed with code ${code}. Stderr: ${stderrData}`, initiator, 'ERROR');
            if (currentJob && currentJob.reject) currentJob.reject(`Process exited with code ${code}`);
        }

        currentJob = null;
        systemState = STATE.IDLE;
        
        // Process next job
        setTimeout(processQueue, 1000); // Small delay
    });
}

function cancelCurrentJob() {
    return new Promise((resolve, reject) => {
        if (systemState !== STATE.RUNNING || !currentJob) {
            return reject('No running job to cancel.');
        }

        log('Cancellation requested.', 'MANUAL', 'CANCEL');
        systemState = STATE.CANCELLING;

        // Kill process
        // On Windows with shell: true, we might need taskkill
        if (process.platform === 'win32') {
             spawn('taskkill', ['/pid', currentJob.process.pid, '/f', '/t']);
        } else {
            currentJob.process.kill('SIGTERM');
        }
        
        // The 'close' event will trigger cleanup, but we might want to handle it specifically if needed.
        // For now, reliance on 'close' is safer.
        resolve('Cancellation signal sent.');
    });
}

// --- SCHEDULER ---

// Internal scheduler disabled in favor of Windows Task Scheduler + Startup Check
// function checkAndRun() {
//    const config = getConfig();
//    if (!config.auto_scrape) return;
//
//    const today = new Date().toISOString().split('T')[0];
//    if (config.last_run !== today) {
//        log(`Daily check: Last run (${config.last_run}) is not today. Scheduling auto-run.`, 'SYSTEM', 'SCHEDULE');
//        queueJob('SYSTEM').catch(err => log(`Scheduled run failed to start: ${err}`, 'SYSTEM', 'ERROR'));
//    }
// }

// Run check every hour (Disabled)
// setInterval(checkAndRun, 60 * 60 * 1000);
// Run on startup (Disabled)
// setTimeout(checkAndRun, 5000);

// --- API ROUTES ---

app.get('/api/status', (req, res) => {
    const config = getConfig();
    res.json({
        state: systemState,
        current_job: currentJob ? {
            id: currentJob.id,
            initiator: currentJob.initiator,
            startTime: currentJob.startTime,
            duration: Date.now() - currentJob.startTime
        } : null,
        queue_length: jobQueue.length,
        last_run: config.last_run,
        auto_scrape: config.auto_scrape,
        history: executionHistory.slice(-5).reverse()
    });
});

app.post('/api/run', (req, res) => {
    const initiator = req.body.initiator || 'MANUAL';
    queueJob(initiator)
        .then(() => res.json({ success: true, message: 'Job started or queued.' }))
        .catch(err => res.status(400).json({ success: false, message: err }));
});

app.post('/api/cancel', (req, res) => {
    cancelCurrentJob()
        .then(msg => res.json({ success: true, message: msg }))
        .catch(err => res.status(400).json({ success: false, message: err }));
});

app.get('/api/logs', (req, res) => {
    res.json({ logs: getLogs() });
});

app.get('/api/config', (req, res) => {
    res.json(getConfig());
});

app.post('/api/config', (req, res) => {
    const newConfig = req.body;
    const current = getConfig();
    const updated = { ...current, ...newConfig };
    saveConfig(updated);
    res.json({ success: true });
});

// Start Server
app.listen(PORT, () => {
    log(`GUI Dashboard running at http://localhost:${PORT}`, 'SYSTEM', 'STARTUP');
});

// Start Discord Bot
startBot();
