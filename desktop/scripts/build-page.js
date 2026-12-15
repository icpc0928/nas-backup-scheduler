// Builds app/index.html from the repo's nas-backup.html (the same page that runs as a Claude artifact).
// The artifact platform wraps the page in its own <html> shell; standalone we add a doctype, charset and
// a strict CSP: the page only runs its own inline code and never loads anything from the network.
const fs = require('fs');
const path = require('path');

const src = path.join(__dirname, '..', '..', 'nas-backup.html');
const outDir = path.join(__dirname, '..', 'app');
const page = fs.readFileSync(src, 'utf8');

const csp = [
  "default-src 'none'",
  "script-src 'unsafe-inline'",
  "style-src 'unsafe-inline'",
  "img-src data:",
  "connect-src 'none'",
].join('; ');

const head = `<!doctype html>
<html lang="zh-Hant"><head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<meta name="viewport" content="width=device-width,initial-scale=1">
</head><body>
`;

fs.mkdirSync(outDir, { recursive: true });
fs.writeFileSync(path.join(outDir, 'index.html'), head + page + '\n</body></html>\n');
console.log(`app/index.html written (${page.length} chars from nas-backup.html)`);
