import { Terminal } from '/wetty/vendor/xterm.mjs';
import { FitAddon } from '/wetty/vendor/addon-fit.mjs';
import { WebLinksAddon } from '/wetty/vendor/addon-web-links.mjs';
import { io } from '/wetty/socket.io/socket.io.esm.min.js';

const op = new URLSearchParams(location.search).get('op') || 'bash';
document.title = `Probo Shell · ${op}`;

const term = new Terminal({
  cursorBlink: true,
  scrollback: 10000,
  fontSize: 14,
  fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, "Liberation Mono", monospace',
  macOptionIsMeta: true,
  theme: {
    background: '#101318',
    foreground: '#d7dae0',
    cursor: '#f0f0f0',
    selectionBackground: 'rgba(160, 180, 220, 0.35)',
  },
});
const fit = new FitAddon();
term.loadAddon(fit);
term.loadAddon(new WebLinksAddon());

const container = document.getElementById('terminal');
term.open(container);
fit.fit();
term.focus();

// Ctrl+C copies when text is selected (otherwise it interrupts) and Ctrl+V
// pastes, as the old hterm client did. Returning false hands the key to the
// browser, whose copy/paste events xterm.js handles.
term.attachCustomKeyEventHandler((event) => {
  if (event.type !== 'keydown' || !event.ctrlKey || event.altKey || event.metaKey) return true;
  const key = event.key.toLowerCase();
  if (key === 'c' && term.hasSelection()) return false;
  if (key === 'v') return false;
  return true;
});

const notice = (message) => term.write(`\r\n\x1b[2m[${message}]\x1b[0m\r\n`);
const problem = (message) => term.write(`\r\n\x1b[31m${message}\x1b[0m\r\n`);

// Word-wrap plain text to `width` columns, keeping its own line breaks.
function wrap(text, width) {
  const lines = [];
  for (let rest of text.split('\n')) {
    while (rest.length > width) {
      const space = rest.lastIndexOf(' ', width);
      const cut = space > 0 ? space : width;
      lines.push(rest.slice(0, cut).trimEnd());
      rest = rest.slice(cut).trimStart();
    }
    lines.push(rest);
  }
  return lines;
}

// Message of the day: a colored bar beside each message, by level.
const MOTD_BAR = { info: '36', warning: '33', critical: '31' };
let shownMotd = '';
function showMotd(messages) {
  // Show it again after a reconnect only if it changed.
  const key = JSON.stringify(messages);
  if (key === shownMotd) return;
  shownMotd = key;
  for (const { level, text } of messages) {
    const bar = `\x1b[${MOTD_BAR[level] ?? MOTD_BAR.info}m▌\x1b[0m `;
    const weight = level === 'critical' ? '\x1b[1m' : '';
    // The server already strips control characters; this is a second line of defense.
    const plain = String(text).replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/g, '');
    for (const line of wrap(plain, Math.max(20, term.cols - 2))) {
      term.write(`${bar}${weight}${line}\x1b[0m\r\n`);
    }
    term.write('\r\n');
  }
}

const socket = io({
  path: '/wetty/socket.io',
  // Called on every (re)connect, so the server always gets the current size.
  auth: (send) => send({ query: location.search, cols: term.cols, rows: term.rows }),
});

// 'running': keystrokes go to the container.
// 'restartable': the command ended; Enter starts a new session.
// 'dead': nothing more can happen (for example, the link expired).
let state = 'running';
let connections = 0;
let retrying = false;

socket.on('connect', () => {
  state = 'running';
  retrying = false;
  if (connections++ > 0) notice('Connected. This is a new session.');
});
socket.on('motd', showMotd);
socket.on('output', (data) => term.write(data));
socket.on('status', (message) => notice(message));
socket.on('exit', ({ code }) => {
  state = 'restartable';
  const detail = code ? ` (exit code ${code})` : '';
  notice(`Session ended${detail}. Press Enter to start a new one.`);
});
socket.on('session-error', (message) => {
  state = 'restartable';
  problem(message);
  notice('Press Enter to try again.');
});
socket.on('connect_error', (error) => {
  if (socket.active) {
    // A network problem; Socket.IO keeps retrying.
    if (!retrying) notice('Cannot reach Probo Shell. Retrying...');
    retrying = true;
    return;
  }
  state = 'dead'; // The server refused the connection, e.g. a bad or expired token.
  problem(error.message);
});
socket.on('disconnect', () => {
  if (socket.active && state === 'running') {
    retrying = true;
    notice('Connection lost. Reconnecting...');
  }
});

term.onData((data) => {
  if (state === 'running') {
    socket.emit('input', data);
  }
  else if (state === 'restartable' && data === '\r') {
    state = 'running';
    socket.connect();
  }
});

term.onResize(({ cols, rows }) => {
  if (socket.connected) socket.emit('resize', { cols, rows });
});

let fitFrame = 0;
const scheduleFit = () => {
  cancelAnimationFrame(fitFrame);
  fitFrame = requestAnimationFrame(() => fit.fit());
};
new ResizeObserver(scheduleFit).observe(container);
document.fonts?.ready.then(scheduleFit);
