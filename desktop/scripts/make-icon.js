// Renders the page's own drawIcon() to build/icon.png (256 px), the icon electron-builder puts on the
// installer, the .exe and the shortcuts. Run with: npm run icon  (needs a display; run once, commit the PNG).
const { app, BrowserWindow } = require('electron');
const fs = require('fs');
const path = require('path');

app.whenReady().then(async () => {
  const page = fs.readFileSync(path.join(__dirname, '..', '..', 'nas-backup.html'), 'utf8');
  const m = page.match(/function drawIcon\(\)\{[\s\S]*?\n\}/);
  if (!m) { console.error('drawIcon() not found in nas-backup.html'); app.exit(1); return; }
  const win = new BrowserWindow({ show: false, webPreferences: { offscreen: true } });
  await win.loadURL('about:blank');
  const dataUrl = await win.webContents.executeJavaScript(`(${m[0]})()`.replace(/^\(function drawIcon/, '(function'));
  const out = path.join(__dirname, '..', 'build', 'icon.png');
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, Buffer.from(dataUrl.split(',')[1], 'base64'));
  console.log('wrote', out);
  app.exit(0);
});
