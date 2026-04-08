const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const os = require('os');
const { spawn } = require('child_process');

function toUtcMs(x) {
  if (typeof x === 'number') return x;
  if (x instanceof Date) return x.getTime();
  const d = new Date(x);
  if (!isNaN(d)) return d.getTime();
  const m = String(x).match(/(\d{4}-\d{2}-\d{2})(?:[ T](\d{2}:\d{2}:\d{2}))?/);
  if (m) return new Date(m[1] + (m[2] ? 'T' + m[2] : 'T00:00:00Z')).getTime();
  const e = String(x).match(/\d{10,13}/);
  if (e) return e[0].length === 13 ? Number(e[0]) : Number(e[0]) * 1000;
  return Date.now();
}

async function findIndexFiles(root) {
  const out = [];
  const stack = [root];
  while (stack.length) {
    const cur = stack.pop();
    let entries;
    try { entries = await fsp.readdir(cur, { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      const p = path.join(cur, e.name);
      if (e.isDirectory()) stack.push(p);
      else if (e.isFile() && e.name === 'index.json') out.push(p);
    }
  }
  return out;
}

async function parseIndex(idxPath) {
  let raw;
  try { raw = await fsp.readFile(idxPath); } catch { return null; }
  let js;
  try { js = JSON.parse(raw.toString('utf8')); } catch { return null; }
  const files = Array.isArray(js.files) ? js.files : [];
  const base = path.dirname(idxPath);
  const metas = [];
  for (const name of files) {
    const abs = path.isAbsolute(name) ? name : path.join(base, name);
    try {
      const st = await fsp.stat(abs);
      const perm = st.mode;
      const ts = st.mtimeMs;
      metas.push({ path: abs, ts, size: st.size, perm });
    } catch {
      metas.push({ path: abs, missing: true });
    }
  }
  return { indexPath: idxPath, base, metas };
}

function groupByTs(metas, tolMs) {
  const groups = [];
  for (const m of metas) {
    if (!m || m.missing) continue;
    const t = Number(m.ts);
    let placed = false;
    for (const g of groups) {
      if (Math.abs(t - g.key) <= tolMs) { g.files.push(m); placed = true; break; }
    }
    if (!placed) groups.push({ key: t, files: [m] });
  }
  groups.sort((a,b)=>a.key-b.key);
  return groups;
}

function fmtUtc(dtMs) {
  const d = new Date(dtMs);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth()+1).padStart(2,'0');
  const day = String(d.getUTCDate()).padStart(2,'0');
  const hh = String(d.getUTCHours()).padStart(2,'0');
  const mm = String(d.getUTCMinutes()).padStart(2,'0');
  const ss = String(d.getUTCSeconds()).padStart(2,'0');
  return `${y}-${m}-${day}_${hh}-${mm}-${ss}`;
}

function zipCmdWindows(dest, files, cwd) {
  const list = files.map(f=>`"${f.path}"`).join(',');
  const ps = `Add-Type -A System.IO.Compression.FileSystem; $d='${dest}'; if (Test-Path $d) { Remove-Item $d -Force }; $zip=[System.IO.Compression.ZipArchive]::new([System.IO.FileStream]::new($d,[System.IO.FileMode]::Create),[System.IO.Compression.ZipArchiveMode]::Create,$false); ${files.map(f=>`$entry=$zip.CreateEntryFromFile('${f.path}', '${path.relative(cwd,f.path).replace(/\\/g,'/')}', [System.IO.Compression.CompressionLevel]::Optimal)`).join('; ')}; $zip.Dispose();`;
  return ['powershell', ['-NoProfile','-NonInteractive','-Command', ps]];
}

function zipCmdUnix(dest, files, cwd) {
  const args = ['-6','-r', dest];
  for (const f of files) args.push(path.relative(cwd, f.path));
  return ['zip', args, { cwd }];
}

function runCmd(cmd, args, opts) {
  return new Promise((resolve) => {
    const p = spawn(cmd, args, opts || {});
    let ok = true;
    p.on('error', () => { ok = false; resolve({ ok:false }); });
    p.on('close', (code) => resolve({ ok: code === 0 }));
  });
}

async function verifyZipWindows(zipPath) {
  const ps = `Add-Type -A System.IO.Compression.FileSystem; $ok=$true; try { $fs=[System.IO.FileStream]::new('${zipPath}',[System.IO.FileMode]::Open); $za=[System.IO.Compression.ZipArchive]::new($fs,[System.IO.Compression.ZipArchiveMode]::Read); foreach($e in $za.Entries){ try { $s=$e.Open(); $b=new-object byte[] 4096; while($s.Read($b,0,$b.Length)>0){} $s.Dispose() } catch { $ok=$false } } $za.Dispose(); $fs.Dispose() } catch { $ok=$false }; if($ok){ exit 0 } else { exit 1 }`;
  const res = await runCmd('powershell',['-NoProfile','-NonInteractive','-Command', ps]);
  return res.ok;
}

async function verifyZipUnix(zipPath) {
  const res = await runCmd('unzip',['-t', zipPath]);
  return res.ok;
}

async function processGroups(root, groups, outDir, retentionDays, logPath) {
  const results = [];
  for (const g of groups) {
    const name = fmtUtc(g.key) + '_archive.zip';
    const dest = path.join(outDir, name);
    const cwd = root;
    let ok;
    if (process.platform === 'win32') {
      const [cmd,args] = zipCmdWindows(dest, g.files, cwd);
      ok = (await runCmd(cmd,args)).ok;
    } else {
      const [cmd,args,opt] = zipCmdUnix(dest, g.files, cwd);
      ok = (await runCmd(cmd,args,opt)).ok;
    }
    let verified = false;
    if (ok) {
      verified = process.platform === 'win32' ? await verifyZipWindows(dest) : await verifyZipUnix(dest);
    }
    results.push({ name, ok, verified, count: g.files.length });
  }
  await applyRetention(outDir, retentionDays, logPath);
  return results;
}

async function applyRetention(dir, days, logPath) {
  if (!days || days <= 0) return;
  const cutoff = Date.now() - days * 86400 * 1000;
  let entries;
  try { entries = await fsp.readdir(dir); } catch { return; }
  for (const n of entries) {
    if (!n.endsWith('_archive.zip')) continue;
    const p = path.join(dir, n);
    let st; try { st = await fsp.stat(p); } catch { continue; }
    if (st.mtimeMs < cutoff) {
      try { await fsp.unlink(p); await appendLog(logPath, { ts: new Date().toISOString(), action:'retention_delete', file:n }); } catch {}
    }
  }
}

async function appendLog(logPath, obj) {
  try {
    const entry = Object.assign({ level: obj.level || 'info', ts: new Date().toISOString() }, obj);
    await rotateIfNeeded(logPath);
    await fsp.appendFile(logPath, JSON.stringify(entry) + os.EOL);
  } catch {}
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

async function main(argv) {
  const args = new Map();
  for (let i=2;i<argv.length;i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const [k,v] = a.split('=');
      args.set(k, v === undefined ? true : v);
    }
  }
  if (args.has('--help')) {
    process.stdout.write('Usage: node archiver.js --root=<dir> [--tolerance-sec=30] [--retention-days=30] [--verbose]\n');
    process.exit(0);
  }
  const root = args.get('--root') || path.resolve(process.cwd());
  const tolSec = Number(args.get('--tolerance-sec') || 30);
  const retentionDays = Number(args.get('--retention-days') || 30);
  const verbose = args.has('--verbose');
  const logPath = path.join(root, 'archive.log');
  const idxFiles = await findIndexFiles(root);
  if (verbose) process.stdout.write(`Found ${idxFiles.length} index files\n`);
  const allMetas = [];
  for (const idx of idxFiles) {
    const parsed = await parseIndex(idx);
    if (!parsed) { await appendLog(logPath, { action:'index_parse_failed', index:idx, level:'warning' }); continue; }
    for (const m of parsed.metas) {
      if (m.missing) { await appendLog(logPath, { action:'file_missing', file:m.path, level:'warning' }); continue; }
      allMetas.push(m);
    }
  }
  const groups = groupByTs(allMetas, tolSec*1000);
  if (verbose) process.stdout.write(`Grouped into ${groups.length} sets\n`);
  const outDir = root;
  const results = await processGroups(root, groups, outDir, retentionDays, logPath);
  for (const r of results) await appendLog(logPath, { action:'group_result', name:r.name, ok:r.ok, verified:r.verified, count:r.count, level: r.ok && r.verified ? 'info' : 'error' });
  process.exit(0);
}

if (require.main === module) main(process.argv);
