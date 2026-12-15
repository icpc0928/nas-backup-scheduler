// Runs the person's own Claude Code CLI for the diagnosis panel.
// Whatever they have set up locally (login, subscription, model, settings) is what gets used.
// If the CLI is not installed, find() returns null and the app hides the panel.
const { execFile, spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

let found; // undefined = not looked yet, null = not installed, string = path

function find() {
  if (found !== undefined) return Promise.resolve(found);
  return new Promise(resolve => {
    execFile('where.exe', ['claude'], { windowsHide: true, timeout: 5000 }, (err, stdout) => {
      const hits = String(stdout || '').split(/\r?\n/).map(s => s.trim()).filter(Boolean);
      const known = path.join(os.homedir(), '.local', 'bin', 'claude.exe');
      if (fs.existsSync(known)) hits.push(known);
      // Prefer the native .exe; an npm install gives claude.cmd, which needs a shell to start.
      found = hits.find(h => /\.exe$/i.test(h)) || hits.find(h => /\.cmd$/i.test(h)) || null;
      resolve(found);
    });
  });
}

// Read-only: only the built-in Read/Grep/Glob tools, no MCP servers, nothing saved as a session.
// --permission-mode default undoes a local "bypass permissions" default, so reads outside the folder stay refused.
// The working directory is a throwaway copy of the data folder (see main.js), so reads stay inside it.
const ARGS = ['-p', '--output-format', 'stream-json', '--verbose', '--include-partial-messages',
  '--tools', 'Read,Grep,Glob', '--permission-mode', 'default', '--strict-mcp-config', '--no-session-persistence'];

function classify(text) {
  if (/not logged in|\/login|please log ?in|authenticat|invalid api key|oauth/i.test(text)) return 'cli_login';
  if (/rate.?limit|usage limit|limit reached|overloaded/i.test(text)) return 'rate_limited';
  return 'cli_error';
}

function run(exe, prompt, cwd, onText) {
  const child = spawn(exe, ARGS, { cwd, windowsHide: true, shell: /\.cmd$/i.test(exe) });
  let buf = '', current = '', final = null, stderr = '', cancelled = false;

  const promise = new Promise((resolve, reject) => {
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => {
      buf += chunk;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
        if (!line) continue;
        let o; try { o = JSON.parse(line); } catch { continue; }
        if (o.type === 'stream_event') {
          const e = o.event || {};
          // Each assistant message streams on its own; show the one being written now.
          if (e.type === 'message_start') current = '';
          else if (e.type === 'content_block_delta' && e.delta?.type === 'text_delta') { current += e.delta.text; onText(current); }
        } else if (o.type === 'result') final = o;
      }
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', d => { stderr = (stderr + d).slice(-4000); });
    child.on('error', err => reject(Object.assign(new Error(err.message), { code: 'cli_error' })));
    child.on('close', () => {
      if (cancelled) return reject(Object.assign(new Error('cancelled'), { code: 'cancelled', text: current }));
      if (final && !final.is_error && typeof final.result === 'string') return resolve({ text: final.result, truncated: false });
      const msg = String((final && final.result) || stderr || 'Claude Code 沒有回應').trim().slice(0, 500);
      reject(Object.assign(new Error(msg), { code: classify(msg), text: current }));
    });
    child.stdin.end(prompt, 'utf8');
  });

  const cancel = () => {
    cancelled = true;
    // Ends the whole process tree: the CLI may have started helpers of its own.
    if (child.pid) execFile('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true }, () => {});
  };
  return { promise, cancel };
}

module.exports = { find, run };
