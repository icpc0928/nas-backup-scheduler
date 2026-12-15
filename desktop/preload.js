// Recreates, for the unchanged nas-backup.html, the two capabilities it asks Claude for:
//   claude.use("desktop") - files, processes, shell, window  -> main.js IPC handlers
//   claude.use("sample")  - the diagnosis panel's Claude     -> the person's own Claude Code CLI
// The page sees a plain window.claude. Only a narrow invoke/listen bridge crosses into the page's world.
const { contextBridge, ipcRenderer } = require('electron');

const listeners = new Map();
ipcRenderer.on('evt', (_e, channel, id, payload) => { const f = listeners.get(channel + ':' + id); if (f) f(payload); });

contextBridge.exposeInMainWorld('__nasDesktop', {
  invoke: (channel, ...args) => ipcRenderer.invoke(channel, ...args),
  listen: (channel, id, cb) => { listeners.set(channel + ':' + id, cb); },
  unlisten: (channel, id) => { listeners.delete(channel + ':' + id); },
});

// Runs in the page's own world, before the page's scripts: it can build real functions,
// promises and AbortSignal listeners, which a context bridge could not pass through.
contextBridge.executeInMainWorld({
  func: () => {
    const B = window.__nasDesktop;
    delete window.__nasDesktop;
    let seq = 0;
    const fail = r => { const e = new Error(r.message); if (r.code) e.code = r.code; if (r.text) e.text = r.text; return e; };
    const call = async (ch, ...a) => { const r = await B.invoke(ch, ...a); if (!r.ok) throw fail(r); return r.v; };

    const fs = {};
    for (const n of ['readFile', 'writeFile', 'appendFile', 'readdir', 'stat', 'lstat', 'exists', 'mkdir', 'realpath']) fs[n] = (...a) => call('fs.' + n, ...a);

    function spawnChild(cmd, args, opts) {
      const id = ++seq, on = { exit: [], close: [], error: [], stdout: [], stderr: [] };
      B.listen('cp', id, ev => {
        const a = ev.type === 'error' ? [new Error(ev.args[0]?.message)] : ev.args;
        for (const f of on[ev.type] || []) { try { f(...a); } catch {} }
        if (ev.type === 'close') B.unlisten('cp', id);
      });
      const pid = call('cp.spawn', id, cmd, args || [], opts || {}).catch(err => { for (const f of on.error) f(err); B.unlisten('cp', id); return null; });
      return {
        pid,
        stdout: { on: (ev, f) => { if (ev === 'data') on.stdout.push(f); } },
        stderr: { on: (ev, f) => { if (ev === 'data') on.stderr.push(f); } },
        stdin: { write: d => pid.then(() => call('cp.stdin', id, d, false)), end: d => pid.then(() => call('cp.stdin', id, d ?? '', true)) },
        on: (ev, f) => { (on[ev] || (on[ev] = [])).push(f); },
        kill: () => pid.then(() => call('cp.kill', id)),
      };
    }

    const info = () => call('os.info');
    const desktop = Object.freeze({
      install: Object.freeze({ state: async () => 'installed', request: async () => 'installed' }),
      // A standalone install already runs with the signed-in Windows user's rights: nothing to ask for.
      permissions: Object.freeze({
        state: async name => {
          const all = { 'full-access': 'granted', notifications: 'unavailable', shortcuts: 'unavailable', overlay: 'unavailable', 'menu-bar': 'unavailable' };
          return name ? all[name] ?? 'unavailable' : all;
        },
        request: async () => ({ 'full-access': 'granted', notifications: 'unavailable', shortcuts: 'unavailable', overlay: 'unavailable', 'menu-bar': 'unavailable' }),
        manage: async () => {},
      }),
      window: Object.freeze({
        setOptions: o => call('win.setOptions', o), getOptions: () => call('win.getOptions'),
        show: () => call('win.show'), hide: () => call('win.hide'),
      }),
      Menu: Object.freeze({ setApplicationMenu: async () => {}, popup: async () => {} }),
      app: Object.freeze({ dock: Object.freeze({
        setIcon: u => call('win.setIcon', u), setBadge: async () => false, setProgress: async () => false, setMenu: async () => false,
      }) }),
      fs: Object.freeze(fs),
      childProcess: Object.freeze({ exec: (cmd, o) => call('cp.exec', cmd, o || {}), spawn: spawnChild }),
      os: Object.freeze({
        platform: async () => 'win32', arch: async () => (await info()).arch, info,
        release: async () => (await info()).release, hostname: async () => (await info()).hostname,
        homedir: async () => (await info()).homedir, tmpdir: async () => (await info()).tmpdir,
        username: async () => (await info()).username, cpus: async () => (await info()).cpus,
        totalmem: async () => (await info()).totalmem, uptime: async () => (await info()).uptime,
      }),
      shell: Object.freeze({ openPath: p => call('shell.openPath', p), showItemInFolder: p => call('shell.showItemInFolder', p), trashItem: p => call('shell.trashItem', p) }),
    });

    // The diagnosis panel: present only when Claude Code is installed on this PC.
    async function makeSample() {
      if (!(await call('claude.find').catch(() => false))) return null;
      const S = (input, opts = {}) => new Promise((resolve, reject) => {
        const sig = opts.signal;
        if (sig?.aborted) return reject(Object.assign(new Error('cancelled'), { code: 'cancelled' }));
        const id = ++seq;
        B.listen('claude', id, ({ text }) => { try { opts.onText?.({ text }); } catch {} });
        const onAbort = () => { B.invoke('claude.cancel', id); };
        sig?.addEventListener('abort', onAbort, { once: true });
        call('claude.run', id, input).then(resolve, reject).finally(() => { B.unlisten('claude', id); sig?.removeEventListener('abort', onAbort); });
      });
      // No tool loop through the page: Claude Code reads the data folder with its own read-only tools.
      S.limits = async () => ({ tools: false });
      return Object.freeze(S);
    }
    let sample;

    Object.defineProperty(window, 'claude', {
      value: Object.freeze({ use: async name => name === 'desktop' ? desktop : name === 'sample' ? (sample ||= makeSample()) : null }),
      writable: false, configurable: false,
    });
  },
});
