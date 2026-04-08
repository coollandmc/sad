// watch_dynmap_simple.js
// Simple Puppeteer watcher for dynmap_world.json responses.
// - Caches each response for 60s
// - While cached, repeatedly processes entries
// - When an entry expires, saves a processed file with players in world "world"

const puppeteer = require("puppeteer");
const NodeCache = require("node-cache");
const fs = require("fs");
const fsp = require("fs/promises");
const path = require("path");
const crypto = require("crypto");
const os = require("os");
const http = require("http");

const START_URL = "https://map.ccnetmc.com/nationsmap/"; // <- use the correct map URL
const WATCH_SUBSTRING = "dynmap_world.json";            // match any dynmap_world.json?=...
const RAW_CACHE_TTL = 60; // seconds for raw dynmap JSON
const PROCESSED_CACHE_TTL = 60 * 60 * 24 * 3; // seconds (3 days) for processed cache
const PROCESS_INTERVAL_MS = 500;    // background worker frequency
const OUTPUT_DIR = path.resolve(process.cwd(), "processed_dynmap");

if (!fs.existsSync(OUTPUT_DIR)) fs.mkdirSync(OUTPUT_DIR, { recursive: true });

function readableTs(ts = Date.now()) {
  const d = new Date(ts);
  return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,"0")}-${String(d.getDate()).padStart(2,"0")}_${String(d.getHours()).padStart(2,"0")}-${String(d.getMinutes()).padStart(2,"0")}-${String(d.getSeconds()).padStart(2,"0")}`;
}

function extractPlayers(json, capturedAt) {
  if (!json) return [];
  const players = json.players || [];
  const out = [];
  
  function parseName(rawName) {
    if (!rawName) return { name: "unknown", rank: null };
    let name = stripHtml(rawName).trim();
    let rank = null;

    // Extract text in [ ] as rank
    const rankMatch = name.match(/\[(.*?)\]/);
    if (rankMatch) {
      rank = rankMatch[1].trim();
      name = name.replace(/\[.*?\]/g, "").trim(); // remove [rank] from name
    }

    // Remove ~ from name
    name = name.replace(/~/g, "").trim();

    return { name, rank };
  }

  if (Array.isArray(players)) {
    for (const p of players) {
      if (p && p.world === "world") {
        const { name, rank } = parseName(p.name || p.player || "unknown");
        out.push({
          player: name,
          rank: rank,
          x: Number(p.x),
          z: Number(p.z),
          originalTimestamp: capturedAt
        });
      }
    }
  } else if (typeof players === "object") {
    for (const k of Object.keys(players)) {
      const p = players[k];
      if (p && p.world === "world") {
        const { name, rank } = parseName(p.name || k);
        out.push({
          player: name,
          rank: rank,
          x: Number(p.x),
          z: Number(p.z),
          originalTimestamp: capturedAt
        });
      }
    }
  }
  return out;
}

function stripHtml(html) {
  if (!html) return "";
  // Remove all HTML tags
  return html.replace(/<[^>]*>/g, "");
}

function saveFinal(data, label, ts) {
  const filename = `players_${label}_${readableTs(ts)}.json`;
  const full = path.join(OUTPUT_DIR, filename);
  fs.writeFileSync(full, JSON.stringify(data, null, 2), "utf8");
  console.log("Saved:", full);
}

// cache stores objects: { url, json, capturedAt }
const rawCache = new NodeCache({ stdTTL: RAW_CACHE_TTL, checkperiod: 1, useClones: false });
const processedCache = new NodeCache({ stdTTL: PROCESSED_CACHE_TTL, checkperiod: 60, useClones: false });

rawCache.on("expired", (key, value) => {
  try {
    const { url, json, capturedAt } = value;

    // Check if we already have a processed version in processedCache
    let extracted = processedCache.get(url);
    if (!extracted) {
      extracted = extractPlayers(json, capturedAt);
      processedCache.set(url, extracted); // store for 3 days
    }

    // derive label from query param if present, else use timestamp
    const m = url.match(/[_?&]_=?(?:_2=)?(\d{9,})/);
    const label = m ? m[1] : String(capturedAt);

    saveFinal(extracted, label, capturedAt);
  } catch (e) {
    console.error("Error on raw cache expired:", e.message);
  }
});

let processingInterval = null;
function startWorker() {
  if (processingInterval) return;
  processingInterval = setInterval(() => {
    const keys = rawCache.keys();
    for (const k of keys) {
      const entry = rawCache.get(k);
      if (!entry) continue;
      try {
        // CPU work performed repeatedly while cached; here we run extractPlayers (no file writes)
        extractPlayers(entry.json, entry.capturedAt);
      } catch (e) {
        // keep running even if one entry fails
      }
    }
  }, PROCESS_INTERVAL_MS);
}

async function run() {
  console.log("Launching watcher...");
  const browser = await puppeteer.launch({ headless: true, args: ["--no-sandbox","--disable-setuid-sandbox"] });
  const page = await browser.newPage();

  page.on("response", async (response) => {
    try {
      const url = response.url();
      if (!url || !url.includes(WATCH_SUBSTRING)) return;

      // read text and parse as JSON
      let text;
      try {
        text = await response.text();
      } catch {
        // can't read body
        return;
      }

      let json;
      try {
        json = JSON.parse(text);
      } catch {
        return;
      }

      const capturedAt = Date.now();
      // store under full URL (including timestamp query)
      rawCache.set(url, { url, json, capturedAt });

      // ensure worker runs while there are cached entries
      startWorker();
    } catch (err) {
      // ignore individual response errors to keep watcher alive
    }
  });

  page.on("requestfailed", req => {
    // silently ignore failed requests unless you want to log them
  });

  await page.goto(START_URL, { waitUntil: "networkidle2", timeout: 60000 }).catch(() => {
    // continue even if initial load times out
  });

  console.log("Watcher running; listening for network responses containing:", WATCH_SUBSTRING);
  console.log("Output directory:", OUTPUT_DIR);
  // keep process alive
}

run().catch(err => {
  console.error("Fatal error:", err);
  process.exit(1);
});

function startOfLocalDay(ts) {
  const d = new Date(ts);
  const y = d.getFullYear();
  const m = d.getMonth();
  const day = d.getDate();
  return new Date(y, m, day, 0, 0, 0, 0).getTime();
}
function endOfLocalDay(ts) {
  const d = new Date(ts);
  const y = d.getFullYear();
  const m = d.getMonth();
  const day = d.getDate();
  return new Date(y, m, day, 23, 59, 59, 999).getTime();
}
async function listFilesRecursive(dir) {
  const out = [];
  const stack = [dir];
  while (stack.length) {
    const cur = stack.pop();
    let entries;
    try { entries = await fsp.readdir(cur, { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      const p = path.join(cur, e.name);
      if (e.isDirectory()) stack.push(p);
      else out.push(p);
    }
  }
  return out;
}
function isJsonFilename(name) {
  return name && name.toLowerCase().endsWith(".json");
}
async function readJsonFileLimited(fp, maxBytes) {
  const st = await fsp.stat(fp);
  if (st.size > maxBytes) throw new Error("MemoryLimitExceeded");
  const buf = await fsp.readFile(fp);
  const txt = buf.toString("utf8");
  let js;
  try { js = JSON.parse(txt); } catch { throw new Error("InvalidJSON"); }
  return { js, size: st.size };
}
function formatDayName(ts) {
  const d = new Date(ts);
  const y = d.getFullYear();
  const m = String(d.getMonth()+1).padStart(2,"0");
  const day = String(d.getDate()).padStart(2,"0");
  return `${y}-${m}-${day}`;
}
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = (c ^ buf[i]) >>> 0;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  }
  return (c ^ 0xffffffff) >>> 0;
}
async function atomicWriteIndex(dir, contentObj) {
  const idxPath = path.join(dir, "index.json");
  const tmpPath = path.join(dir, "index.json.tmp");
  const lockPath = path.join(dir, "index.lock");
  const crcPath = path.join(dir, "index.crc");
  let lockFd = null;
  try {
    lockFd = await fsp.open(lockPath, "wx");
  } catch (e) {
    try {
      const st = await fsp.stat(lockPath);
      const age = Date.now() - st.mtimeMs;
      if (age > 5 * 60 * 1000) await fsp.unlink(lockPath);
      lockFd = await fsp.open(lockPath, "wx");
    } catch {}
  }
  const buf = Buffer.from(JSON.stringify(contentObj));
  await fsp.writeFile(tmpPath, buf);
  const crc = crc32(buf);
  await fsp.writeFile(crcPath + ".tmp", Buffer.from(String(crc)));
  await fsp.rename(tmpPath, idxPath);
  await fsp.rename(crcPath + ".tmp", crcPath);
  if (lockFd) await lockFd.close();
  try { await fsp.unlink(lockPath); } catch {}
}
async function recoverIndex(dir) {
  const idxPath = path.join(dir, "index.json");
  const tmpPath = path.join(dir, "index.json.tmp");
  const lockPath = path.join(dir, "index.lock");
  try {
    const st = await fsp.stat(tmpPath);
    if (st && st.size > 0) await fsp.rename(tmpPath, idxPath);
  } catch {}
  try {
    const st = await fsp.stat(lockPath);
    if (st && Date.now() - st.mtimeMs > 5 * 60 * 1000) await fsp.unlink(lockPath);
  } catch {}
}
async function readIndex(dir) {
  const idxPath = path.join(dir, "index.json");
  try { const buf = await fsp.readFile(idxPath); return JSON.parse(buf.toString("utf8")); } catch { return { files: [] }; }
}
async function writeDailyCompressed(dir, targetDir, startMs, endMs, memLimitBytes) {
  await recoverIndex(targetDir);
  const all = await listFilesRecursive(dir);
  const today = [];
  for (const fp of all) {
    if (!isJsonFilename(fp)) continue;
    let st;
    try { st = await fsp.stat(fp); } catch { continue; }
    const mt = st.mtimeMs;
    if (mt >= startMs && mt <= endMs) today.push({ fp, st });
  }
  const dayName = formatDayName(startMs);
  const outName = `${dayName}_compressed.json`;
  const outPath = path.join(targetDir, outName);
  const hash = crypto.createHash("sha256");
  const ws = fs.createWriteStream(outPath);
  let totalBytes = 0;
  let count = 0;
  const header = { meta: { originalFileCount: 0, totalUncompressedSize: 0, compressionTimestamp: new Date().toISOString(), sha256: "" }, data: [] };
  const prefix = Buffer.from("{" + "\"meta\":" + JSON.stringify(header.meta) + ",\"data\":[");
  ws.write(prefix);
  hash.update(prefix);
  let first = true;
  for (const it of today) {
    try {
      const { js, size } = await readJsonFileLimited(it.fp, memLimitBytes);
      const arr = Array.isArray(js) ? js : (Array.isArray(js && js.data) ? js.data : []);
      for (let i = 0; i < arr.length; i++) {
        const chunk = Buffer.from((first ? "" : ",") + JSON.stringify(arr[i]));
        ws.write(chunk);
        hash.update(chunk);
        first = false;
      }
      totalBytes += size;
      count++;
    } catch (e) {
    }
  }
  const suffix = Buffer.from("]}" );
  ws.write(suffix);
  hash.update(suffix);
  await new Promise(resolve => ws.end(resolve));
  const digest = hash.digest("hex");
  const metaPatch = { originalFileCount: count, totalUncompressedSize: totalBytes, compressionTimestamp: new Date().toISOString(), sha256: digest };
  try {
    const raw = await fsp.readFile(outPath);
    const obj = JSON.parse(raw.toString("utf8"));
    obj.meta = metaPatch;
    await fsp.writeFile(outPath, JSON.stringify(obj));
  } catch {}
  let idx = await readIndex(targetDir);
  const keep = [];
  for (const name of idx.files || []) {
    if (!name) continue;
    const base = String(name).split("/").pop();
    if (base && base.includes(dayName)) continue;
    keep.push(base);
  }
  if (!keep.includes(outName)) keep.push(outName);
  await atomicWriteIndex(targetDir, { files: keep });
}
function msToNextDailyTrigger() {
  const now = new Date();
  const next = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 23, 59, 59, 999);
  if (next.getTime() <= now.getTime()) next.setDate(next.getDate() + 1);
  return next.getTime() - now.getTime();
}
async function runDaily() {
  const memLimit = Number(process.env.COMP_MEM_LIMIT || 1024 * 1024 * 1024);
  setTimeout(async function tick() {
    try {
      const start = startOfLocalDay(Date.now());
      const end = endOfLocalDay(Date.now());
      await writeDailyCompressed(OUTPUT_DIR, OUTPUT_DIR, start, end, memLimit);
    } catch {}
    setTimeout(tick, msToNextDailyTrigger());
  }, msToNextDailyTrigger());
}
if (process.argv.includes("compress-now")) {
  (async () => {
    const memLimit = Number(process.env.COMP_MEM_LIMIT || 1024 * 1024 * 1024);
    const start = startOfLocalDay(Date.now());
    const end = endOfLocalDay(Date.now());
    await writeDailyCompressed(OUTPUT_DIR, OUTPUT_DIR, start, end, memLimit);
    await deleteObsoleteForDay(OUTPUT_DIR, formatDayName(start));
    process.exit(0);
  })();
} else {
  runDaily();
  startHttpServer();
}

async function deleteObsoleteForDay(dir, dayName) {
  const compressedName = `${dayName}_compressed.json`;
  const files = await listFilesRecursive(dir);
  const deleted = [];
  for (const fp of files) {
    if (!isJsonFilename(fp)) continue;
    const base = path.basename(fp);
    if (base.includes(dayName) && base !== compressedName) {
      try { await fsp.unlink(fp); deleted.push(base); }
      catch (e) { }
    }
  }
  if (deleted.length) {
    try { await fsp.appendFile(path.join(dir, 'compress.log'), `[${new Date().toISOString()}] deleted ${deleted.length}: ${deleted.join(', ')}\n`);} catch {}
  }
  return deleted;
}

let isCompressRunning = false;
function startHttpServer() {
  const port = Number(process.env.PORT || 3000);
  const srv = http.createServer(async (req, res) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }
    const reqId = crypto.randomBytes(8).toString('hex');
    const clientIp = (req.socket && req.socket.remoteAddress) || 'unknown';
    await logLine('server.log', 'info', 'request', { id:reqId, ip:clientIp, method:req.method, url:req.url });
    if (req.url && req.url.startsWith('/compress-now')) {
      async function readJsonBody(req) {
        return new Promise((resolve) => {
          let data = '';
          req.on('data', chunk => { data += chunk; });
          req.on('end', () => {
            try { resolve(JSON.parse(data || '{}')); } catch { resolve({}); }
          });
          req.on('error', () => resolve({}));
        });
      }
      function parseMs(val) {
        if (val == null) return null;
        if (typeof val === 'number') return val;
        const s = String(val);
        if (/^\d{10,13}$/.test(s)) return s.length === 13 ? Number(s) : Number(s)*1000;
        const d = new Date(s);
        if (!isNaN(d)) return d.getTime();
        return null;
      }
      function sod(ms) { const d=new Date(ms); return new Date(d.getFullYear(),d.getMonth(),d.getDate(),0,0,0,0).getTime(); }
      function eod(ms) { const d=new Date(ms); return new Date(d.getFullYear(),d.getMonth(),d.getDate(),23,59,59,999).getTime(); }
      const token = process.env.COMPRESS_TOKEN || '';
      if (token) {
        const hdr = req.headers['authorization'] || req.headers['x-compress-token'];
        const okAuth = (typeof hdr === 'string' && (hdr === ('Bearer ' + token) || hdr === token));
        if (!okAuth) {
          res.writeHead(401, {'Content-Type':'application/json'});
          res.end(JSON.stringify({ ok:false, error:'Unauthorized' }));
          await logLine('compress.log', 'warning', 'unauthorized', { id:reqId, ip:clientIp });
          return;
        }
      }
      if (isCompressRunning) { res.writeHead(429, {'Content-Type':'application/json'}); res.end(JSON.stringify({ ok:false, error:'Already running' })); return; }
      isCompressRunning = true;
      const started = Date.now();
      const memLimit = Number(process.env.COMP_MEM_LIMIT || 1024 * 1024 * 1024);
      try {
        let start = null, end = null;
        const body = req.method === 'POST' ? await readJsonBody(req) : {};
        const urlObj = new URL('http://localhost' + (req.url || '/'));
        const qStart = urlObj.searchParams.get('start') || urlObj.searchParams.get('startMs') || urlObj.searchParams.get('from');
        const qEnd = urlObj.searchParams.get('end') || urlObj.searchParams.get('endMs') || urlObj.searchParams.get('to');
        const nowMs = Date.now();
        const bStart = parseMs(body.startMs ?? body.start ?? body.startDate);
        const bEnd = parseMs(body.endMs ?? body.end ?? body.endDate);
        const pStart = parseMs(qStart);
        const pEnd = parseMs(qEnd);
        start = bStart ?? pStart ?? startOfLocalDay(nowMs);
        end = bEnd ?? pEnd ?? endOfLocalDay(nowMs);
        start = sod(start);
        end = eod(end);
        if (!start || !end || end < start) {
          res.writeHead(400, {'Content-Type':'application/json'});
          res.end(JSON.stringify({ ok:false, error:'Invalid date range' }));
          await logLine('compress.log', 'warning', 'invalid_range', { id:reqId, start, end });
          isCompressRunning = false;
          return;
        }
        await writeDailyCompressed(OUTPUT_DIR, OUTPUT_DIR, start, end, memLimit);
        const day = formatDayName(start);
        const deleted = await deleteObsoleteForDay(OUTPUT_DIR, day);
        const fname = `${day}_compressed.json`;
        let meta = null;
        try {
          const raw = await fsp.readFile(path.join(OUTPUT_DIR, fname));
          const js = JSON.parse(raw.toString('utf8'));
          meta = js && js.meta || null;
        } catch {}
        res.writeHead(200, {'Content-Type':'application/json'});
        const payload = { ok:true, output: fname, outputUrl: `processed_dynmap/${fname}`, deleted, elapsedMs: Date.now()-started };
        if (meta) payload.meta = meta;
        res.end(JSON.stringify(payload));
        await logLine('compress.log', 'info', 'completed', { id:reqId, file:fname, deleted:deleted.length, elapsedMs: Date.now()-started, meta });
      } catch (e) {
        res.writeHead(500, {'Content-Type':'application/json'});
        const msg = e && e.message || String(e);
        res.end(JSON.stringify({ ok:false, error: msg }));
        await logLine('compress.log', 'error', 'compress_failed', { id:reqId, error: msg });
      } finally {
        isCompressRunning = false;
      }
      return;
    }
    if (req.url && req.url.startsWith('/client-log') && req.method === 'POST') {
      const body = await new Promise((resolve)=>{let d=''; req.on('data',c=>d+=c); req.on('end',()=>resolve(d)); req.on('error',()=>resolve(''));});
      let arr=[]; try { arr = JSON.parse(body); if (!Array.isArray(arr)) arr=[]; } catch { arr=[]; }
      try {
        await rotateIfNeeded(path.join(OUTPUT_DIR, 'client.log'));
        for (const it of arr) {
          const safe = sanitize(it);
          await fsp.appendFile(path.join(OUTPUT_DIR,'client.log'), JSON.stringify({ ts: fmtTs(), ...safe }) + os.EOL);
        }
        res.writeHead(200, {'Content-Type':'application/json'});
        res.end(JSON.stringify({ ok:true, count: arr.length }));
      } catch (e) {
        res.writeHead(500, {'Content-Type':'application/json'});
        res.end(JSON.stringify({ ok:false }));
      }
      return;
    }
    res.writeHead(404, {'Content-Type':'application/json'});
    res.end(JSON.stringify({ ok:false, error:'Not Found' }));
  });
  srv.listen(port, () => {
    console.log('HTTP control server listening on port', port);
  });
}
function fmtTs() {
  const d = new Date();
  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  return { iso: d.toISOString(), tz };
}
function sanitize(obj) {
  const o = JSON.parse(JSON.stringify(obj||{}));
  if (o && o.headers) {
    delete o.headers['authorization'];
    delete o.headers['Authorization'];
  }
  return o;
}
async function rotateIfNeeded(filePath, maxBytes = 5 * 1024 * 1024, keep = 5) {
  try {
    const st = await fsp.stat(filePath);
    if (st.size < maxBytes) return;
  } catch { return; }
  const dir = path.dirname(filePath);
  const base = path.basename(filePath);
  const ts = new Date();
  const name = `${base}.${ts.getFullYear()}${String(ts.getMonth()+1).padStart(2,'0')}${String(ts.getDate()).padStart(2,'0')}_${String(ts.getHours()).padStart(2,'0')}${String(ts.getMinutes()).padStart(2,'0')}${String(ts.getSeconds()).padStart(2,'0')}`;
  try { await fsp.rename(filePath, path.join(dir, name)); } catch {}
  try {
    const files = await fsp.readdir(dir);
    const matches = files.filter(n => n.startsWith(base + '.')).map(n => ({ n, p: path.join(dir,n) }));
    if (matches.length > keep) {
      matches.sort((a,b)=>a.n.localeCompare(b.n));
      for (let i=0;i<matches.length-keep;i++) {
        try { await fsp.unlink(matches[i].p); } catch {}
      }
    }
  } catch {}
}
async function logLine(fileName, level, message, extra) {
  try {
    const p = path.join(OUTPUT_DIR, fileName);
    const entry = { level, msg: String(message), meta: extra||null, ts: fmtTs() };
    await rotateIfNeeded(p);
    await fsp.appendFile(p, JSON.stringify(entry) + os.EOL);
  } catch {}
}
