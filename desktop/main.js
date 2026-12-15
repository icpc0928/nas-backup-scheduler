// Standalone Windows host for nas-backup.html.
// The page was written against Claude's desktop API (claude.use("desktop")); preload.js recreates that API
// and every call lands here, in the main process, as one IPC handler.
const { app, BrowserWindow, ipcMain, shell, nativeImage, Menu } = require('electron');
const path = require('path');
const fsp = require('fs/promises');
const os = require('os');
const { exec, spawn, execFile } = require('child_process');
const claude = require('./claude-cli');

if (!app.requestSingleInstanceLock()) { app.quit(); }

let win = null;
const PAGE = path.join(__dirname, 'app', 'index.html');
const DATA_DIR = path.join(os.homedir(), 'Documents', 'NasBackup'); // same folder the page and engine use

function createWindow() {
  win = new BrowserWindow({
    width: 1100, height: 760, minWidth: 780, minHeight: 520, show: false,
    title: 'NAS 備份排程',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true, sandbox: true, nodeIntegration: false, spellcheck: false,
    },
  });
  Menu.setApplicationMenu(null);
  win.loadFile(PAGE);
  win.once('ready-to-show', () => win.show());
  // The page never navigates. Links to https pages open in the browser; anything else is refused.
  win.webContents.setWindowOpenHandler(({ url }) => { if (url.startsWith('https://')) shell.openExternal(url); return { action: 'deny' }; });
  win.webContents.on('will-navigate', e => e.preventDefault());
  win.on('closed', () => { win = null; });
}

app.on('second-instance', () => { if (win) { if (win.isMinimized()) win.restore(); win.focus(); } });
app.whenReady().then(createWindow);
app.on('window-all-closed', () => app.quit());

// Every handler answers {ok, v} or {ok:false, message, code}: Electron would otherwise prefix error
// messages with "Error invoking remote method", and the page reads codes like "ENOENT: ..." from them.
function handle(name, fn) {
  ipcMain.handle(name, async (event, ...args) => {
    if (!win || event.sender !== win.webContents) return { ok: false, message: 'EPERM: unknown sender' };
    try { return { ok: true, v: await fn(event, ...args) }; }
    catch (err) { return { ok: false, message: String(err?.message || err), code: err?.code, text: err?.text }; }
  });
}
const send = (event, ...args) => { if (!event.sender.isDestroyed()) event.sender.send('evt', ...args); };

/* ---------- files ---------- */
const flags = s => ({ isFile: s.isFile(), isDirectory: s.isDirectory(), isSymbolicLink: s.isSymbolicLink() });
const stats = s => ({ size: s.size, mode: s.mode, mtimeMs: s.mtimeMs, ctimeMs: s.ctimeMs, birthtimeMs: s.birthtimeMs, ...flags(s) });
handle('fs.readFile', (e, p, enc) => enc ? fsp.readFile(p, enc) : fsp.readFile(p).then(b => new Uint8Array(b)));
handle('fs.writeFile', (e, p, data, enc) => fsp.writeFile(p, data, enc));
handle('fs.appendFile', (e, p, data, enc) => fsp.appendFile(p, data, enc));
handle('fs.readdir', async (e, p) => (await fsp.readdir(p, { withFileTypes: true })).map(d => ({ name: d.name, ...flags(d) })));
handle('fs.stat', async (e, p) => stats(await fsp.stat(p)));
handle('fs.lstat', async (e, p) => stats(await fsp.lstat(p)));
handle('fs.exists', (e, p) => fsp.access(p).then(() => true, () => false));
handle('fs.mkdir', (e, p, o) => fsp.mkdir(p, o));
handle('fs.realpath', (e, p) => fsp.realpath(p));

/* ---------- processes (exec runs in cmd.exe, as in Claude's desktop API) ---------- */
// The engine prints UTF-8, but plain cmd tools print in the console's OEM code page (950 = Big5 on
// Traditional Chinese Windows). Take UTF-8 when the bytes are valid UTF-8, else decode as the OEM page.
const OEM_LABELS = { 950: 'big5', 936: 'gbk', 932: 'shift_jis', 949: 'euc-kr', 866: 'ibm866', 874: 'windows-874', 65001: 'utf-8' };
let oemDecoder;
function oem() {
  if (oemDecoder) return oemDecoder;
  let cp = 0;
  try { cp = +(/OEMCP\s+REG_SZ\s+(\d+)/.exec(require('child_process').execFileSync('reg.exe',
    ['query', 'HKLM\\SYSTEM\\CurrentControlSet\\Control\\Nls\\CodePage', '/v', 'OEMCP'], { windowsHide: true, encoding: 'latin1' })) || [])[1]; } catch {}
  try { oemDecoder = new TextDecoder(OEM_LABELS[cp] || 'windows-1252'); } catch { oemDecoder = new TextDecoder('windows-1252'); }
  return oemDecoder;
}
const utf8 = new TextDecoder('utf-8', { fatal: true });
const decode = buf => { if (!buf?.length) return ''; try { return utf8.decode(buf); } catch { return oem().decode(buf); } };

handle('cp.exec', (e, cmd, o = {}) => new Promise(resolve => {
  const child = exec(cmd, { cwd: o.cwd, env: o.env ? { ...process.env, ...o.env } : undefined, timeout: o.timeout || 0,
    windowsHide: true, maxBuffer: 32 * 1024 * 1024, encoding: 'buffer' }, (err, out, errOut) => {
    const code = err ? (typeof err.code === 'number' ? err.code : null) : 0;
    const stderr = decode(errOut);
    resolve({ stdout: decode(out), stderr: stderr || (err && code === null && !err.signal ? err.message : ''), code, signal: err?.signal || null, truncated: false });
  });
  if (o.input != null) child.stdin.end(String(o.input)); else child.stdin.end();
}));

const children = new Map();
handle('cp.spawn', (e, id, cmd, args = [], o = {}) => {
  const child = spawn(cmd, args, { cwd: o.cwd, env: o.env ? { ...process.env, ...o.env } : undefined, shell: !!o.shell, windowsHide: true });
  children.set(id, child);
  const fire = (type, ...a) => send(e, 'cp', id, { type, args: a });
  child.stdout?.setEncoding('utf8'); child.stdout?.on('data', d => fire('stdout', d));
  child.stderr?.setEncoding('utf8'); child.stderr?.on('data', d => fire('stderr', d));
  child.on('error', err => fire('error', { message: err.message }));
  child.on('exit', (c, s) => fire('exit', c, s));
  child.on('close', (c, s) => { fire('close', c, s); children.delete(id); });
  return child.pid ?? null;
});
handle('cp.kill', (e, id) => {
  const child = children.get(id);
  if (child?.pid) execFile('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true }, () => {});
});
handle('cp.stdin', (e, id, data, end) => { const c = children.get(id); if (!c) throw Object.assign(new Error('ESRCH: process has exited'), { code: 'ESRCH' }); end ? c.stdin.end(data) : c.stdin.write(data); });

/* ---------- system ---------- */
handle('os.info', () => ({ platform: process.platform, arch: process.arch, release: os.release(), hostname: os.hostname(), homedir: os.homedir(),
  tmpdir: os.tmpdir(), username: os.userInfo().username, cpus: os.cpus().length, totalmem: os.totalmem(), uptime: os.uptime() }));
handle('shell.openPath', async (e, p) => { const err = await shell.openPath(p); if (err) throw new Error(err); });
handle('shell.showItemInFolder', (e, p) => shell.showItemInFolder(p));
handle('shell.trashItem', (e, p) => shell.trashItem(p));

/* ---------- window ---------- */
let lastOptions = {};
handle('win.setOptions', (e, o = {}) => {
  lastOptions = o;
  if (o.minWidth || o.minHeight) win.setMinimumSize(o.minWidth || 0, o.minHeight || 0);
  if (o.width && o.height) { const [w, h] = win.getSize(); if (w !== o.width || h !== o.height) win.setSize(o.width, o.height); }
  return { applied: 'now', reloading: false, options: o };
});
handle('win.getOptions', () => ({ options: lastOptions, applied: lastOptions }));
handle('win.show', () => { win.show(); win.focus(); });
handle('win.hide', () => win.minimize());
handle('win.setIcon', (e, dataUrl) => { const img = nativeImage.createFromDataURL(dataUrl); if (!img.isEmpty()) win.setIcon(img); return { written: !img.isEmpty() }; });

/* ---------- Claude diagnosis through the person's own Claude Code CLI ---------- */
const STANDALONE_NOTE = `You are answering inside the standalone Windows version of the app, through Claude Code.
The list_jobs, read_log and test_destination tools named in the rules below do not exist here. Instead:
- Your working directory is a copy of the app's data folder made for this question. Use Read, Grep and Glob there only: config.json (jobs; Telegram settings removed), status\\<jobId>.json, logs\\<jobId>.log (only the last 1 MB of each log).
- Grep the logs for lines with an error number such as "ERROR " or "(0x", and read only the end of a log.
- You cannot run commands or test a destination. If a connection test is needed, ask the person to press "測試連線" in the app.
- Your final message is shown to the person exactly as written: plain text only.`;

function buildPrompt(input) {
  const [first, ...turns] = Array.isArray(input) ? input : [];
  const text = m => typeof m?.content === 'string' ? m.content : JSON.stringify(m?.content ?? '');
  const convo = turns.map(t => `[${t.role === 'assistant' ? 'You' : 'Person'}]\n${text(t)}`).join('\n\n');
  return `${STANDALONE_NOTE}\n\n${text(first)}\n\n=== Conversation so far ===\n${convo}\n\n=== Reply to the person's last message. ===`;
}

// Claude Code works in a throwaway copy of the data folder, never in the folder itself:
// config.json there holds the Telegram bot token, which must not reach Claude.
const LOG_TAIL = 1024 * 1024;
async function makeWorkspace() {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'nasbackup-claude-'));
  try {
    const cfg = JSON.parse((await fsp.readFile(path.join(DATA_DIR, 'config.json'), 'utf8')).replace(/^﻿/, ''));
    const tg = cfg.telegram;
    delete cfg.telegram;
    cfg.telegramConfigured = !!(tg && tg.token && tg.chatId);
    await fsp.writeFile(path.join(dir, 'config.json'), JSON.stringify(cfg, null, 2));
  } catch {}
  for (const sub of ['status', 'logs']) {
    const from = path.join(DATA_DIR, sub), to = path.join(dir, sub);
    await fsp.mkdir(to);
    let names = []; try { names = await fsp.readdir(from); } catch {}
    for (const n of names) {
      if (!/\.(json|log)$/i.test(n)) continue;
      const fh = await fsp.open(path.join(from, n), 'r').catch(() => null);
      if (!fh) continue;
      try {
        const { size } = await fh.stat(), len = Math.min(size, LOG_TAIL), buf = Buffer.alloc(len);
        await fh.read(buf, 0, len, size - len);
        await fsp.writeFile(path.join(to, n), buf);
      } finally { await fh.close(); }
    }
  }
  return dir;
}

const runs = new Map();
handle('claude.find', async () => !!(await claude.find()));
handle('claude.run', async (e, id, input) => {
  const exe = await claude.find();
  if (!exe) throw Object.assign(new Error('Claude Code is not installed'), { code: 'not_declared' });
  const dir = await makeWorkspace();
  const r = claude.run(exe, buildPrompt(input), dir, text => send(e, 'claude', id, { text }));
  runs.set(id, r);
  try { return await r.promise; }
  finally { runs.delete(id); fsp.rm(dir, { recursive: true, force: true, maxRetries: 3 }).catch(() => {}); }
});
handle('claude.cancel', (e, id) => { runs.get(id)?.cancel(); });
