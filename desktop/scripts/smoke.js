// Smoke test: starts the real app (main.js), waits for the page, checks the desktop bridge and the
// diagnosis panel, and saves a screenshot. Read-only: it never saves settings or starts a backup.
// Run with: npx electron scripts/smoke.js [--ask] [--no-claude]
//   --ask also sends one question to Claude Code (uses the person's Claude plan)
const { app, BrowserWindow } = require('electron');
const fs = require('fs');
const path = require('path');

const ask = process.argv.includes('--ask');
const out = path.join(__dirname, '..', 'dist', 'smoke.png');
const wait = ms => new Promise(r => setTimeout(r, ms));

app.on('browser-window-created', (_e, win) => {
  win.webContents.once('did-finish-load', async () => {
    const wc = win.webContents;
    const run = js => wc.executeJavaScript(js, true);
    const report = {};
    try {
      await wait(6000); // engine Status call
      report.page = await run(`({ title: document.title, text: document.body.innerText.slice(0, 400) })`);
      report.bridge = await run(`(async () => {
        const D = await window.claude.use('desktop');
        const home = await D.os.homedir();
        const r = await D.childProcess.exec('echo 中文 ok', { timeout: 10000 });
        let missing; try { await D.fs.readFile(home + '\\\\no-such-file.txt', 'utf8'); } catch (e) { missing = e.message.slice(0, 40); }
        return { home, perm: await D.permissions.state('full-access'), exec: r.stdout.trim(), code: r.code,
          docs: (await D.fs.readdir(home)).length, missing };
      })()`);
      report.sample = await run(`(async () => { const S = await window.claude.use('sample'); return S ? 'available' : 'hidden'; })()`);
      if (ask) {
        report.answer = await run(`(async () => {
          const S = await window.claude.use('sample'); let last = '', chunks = 0;
          const r = await S([{ role: 'user', content: 'Rules: reply in Traditional Chinese, one sentence.' }, { role: 'user', content: '這個資料夾裡有幾個 status 檔?' }],
            { onText: ({ text }) => { last = text; chunks++; } });
          return { text: r.text, chunks };
        })()`);
      }
      fs.mkdirSync(path.dirname(out), { recursive: true });
      fs.writeFileSync(out, (await wc.capturePage()).toPNG());
      report.screenshot = out;
    } catch (e) { report.error = String(e && e.stack || e); }
    console.log(JSON.stringify(report, null, 2));
    app.exit(report.error ? 1 : 0);
  });
});

// --no-claude: act as if Claude Code were not installed, to check the panel stays hidden.
if (process.argv.includes('--no-claude')) require('../claude-cli').find = async () => null;
require('../main.js');
