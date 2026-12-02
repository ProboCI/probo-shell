import http from 'node:http';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { Server } from 'socket.io';
import { AuthError, auditFields, verifyShellToken } from './auth.js';
import { OperationError, buildCommand } from './operations.js';
import { createSanitizer } from './sanitize.js';
import { SessionError, ShellSession } from './session.js';

const require = createRequire(import.meta.url);
const PUBLIC_DIR = fileURLToPath(new URL('../public', import.meta.url));

// Browser libraries served straight from node_modules, so there is no build step.
const VENDOR_FILES = new Map([
  ['xterm.mjs', require.resolve('@xterm/xterm/lib/xterm.mjs')],
  ['xterm.css', require.resolve('@xterm/xterm/css/xterm.css')],
  ['addon-fit.mjs', require.resolve('@xterm/addon-fit/lib/addon-fit.mjs')],
  ['addon-web-links.mjs', require.resolve('@xterm/addon-web-links/lib/addon-web-links.mjs')],
]);

const CONTENT_SECURITY_POLICY = [
  "default-src 'none'",
  "script-src 'self'",
  // xterm.js adds <style> elements for its theme.
  "style-src 'self' 'unsafe-inline'",
  "connect-src 'self'",
  "img-src 'self' data:",
  "font-src 'self'",
  "base-uri 'none'",
  "form-action 'none'",
].join('; ');

const MAX_COLS = 1000;
const MAX_ROWS = 500;

function parseSize(value) {
  const cols = Number(value?.cols);
  const rows = Number(value?.rows);
  if (!Number.isInteger(cols) || !Number.isInteger(rows)) return null;
  if (cols < 1 || rows < 1 || cols > MAX_COLS || rows > MAX_ROWS) return null;
  return { cols, rows };
}

/**
 * The HTTP server: static client files plus the Socket.IO endpoint that runs
 * one ShellSession per connection.
 *
 * Wire contract with probo-web: the page is opened at
 * `/?<authQuery>=<jwt>&op=<operation>[&log-length=<n|all>]`, and the client
 * passes that query string to the socket at /wetty/socket.io.
 */
export function createShellServer({ settings, docker, log, motd = null }) {
  const sanitize = createSanitizer(settings.sanitizeRules);
  const sessions = new Set();

  const app = express();
  app.disable('x-powered-by');
  app.use((req, res, next) => {
    res.set({
      'Content-Security-Policy': CONTENT_SECURITY_POLICY,
      'Referrer-Policy': 'no-referrer',
      'X-Content-Type-Options': 'nosniff',
    });
    next();
  });

  app.get('/healthz', async (req, res) => {
    try {
      await docker.ping();
      res.json({ status: 'ok', sessions: sessions.size });
    }
    catch {
      res.status(503).json({ status: 'docker unavailable', sessions: sessions.size });
    }
  });

  app.get('/wetty/vendor/:file', (req, res, next) => {
    const file = VENDOR_FILES.get(req.params.file);
    return file ? res.sendFile(file) : next();
  });

  app.use(express.static(PUBLIC_DIR, {
    setHeaders(res, filePath) {
      // The page URL carries the token; keep it out of caches.
      if (filePath.endsWith('.html')) res.set('Cache-Control', 'no-store');
    },
  }));

  const httpServer = http.createServer(app);
  const io = new Server(httpServer, { path: '/wetty/socket.io' });

  // Reject bad tokens and operations before a session is created. The message
  // reaches the browser as a connect_error.
  io.use((socket, next) => {
    const params = new URLSearchParams(String(socket.handshake.auth?.query ?? ''));
    try {
      const build = verifyShellToken(params.get(settings.authQuery), settings.secret);
      const op = params.get('op') || 'bash';
      const command = buildCommand(settings.operations, op, params.get('log-length'));
      socket.data = { build, op, command };
      next();
    }
    catch (error) {
      if (error instanceof AuthError || error instanceof OperationError) {
        log.info({ reason: error.message, address: clientAddress(socket) }, 'connection rejected');
        return next(new Error(error.message));
      }
      log.error({ err: error }, 'error while authenticating connection');
      next(new Error('Unexpected server error.'));
    }
  });

  io.on('connection', (socket) => {
    const { build, op, command } = socket.data;
    const size = parseSize(socket.handshake.auth) ?? { cols: 80, rows: 24 };
    const sessionLog = log.child({ session: socket.id, op, ...auditFields(build), address: clientAddress(socket) });

    const session = new ShellSession({
      docker,
      containerName: build.containerName,
      command,
      cols: size.cols,
      rows: size.rows,
      log: sessionLog,
    });
    sessions.add(session);

    // Sent before the session starts, so it appears above the command's output.
    const messages = motd?.current() ?? [];
    if (messages.length) socket.emit('motd', messages);

    session.on('status', (message) => socket.emit('status', message));
    session.on('output', (text) => socket.emit('output', sanitize(text)));
    session.on('exit', (code) => {
      sessionLog.info({ exitCode: code }, 'command exited');
      socket.emit('exit', { code });
      socket.disconnect();
    });

    socket.on('input', (data) => {
      if (typeof data === 'string') session.write(data);
    });
    socket.on('resize', (value) => {
      const next = parseSize(value);
      if (next) session.resize(next.cols, next.rows);
    });
    socket.on('disconnect', (reason) => {
      sessionLog.info({ reason }, 'session closed');
      session.close().finally(() => sessions.delete(session));
    });

    session.start().then(
      () => sessionLog.info({ command }, 'session started'),
      (error) => {
        const message = error instanceof SessionError ? error.message : 'Could not connect to the build container.';
        sessionLog.error({ err: error }, 'session failed to start');
        socket.emit('session-error', message);
        socket.disconnect();
      },
    );
  });

  return {
    app,
    httpServer,
    io,
    sessions,

    listen(port, host) {
      return new Promise((resolve, reject) => {
        httpServer.once('error', reject);
        httpServer.listen(port, host, () => {
          httpServer.off('error', reject);
          resolve(httpServer.address());
        });
      });
    },

    /** Disconnect everyone and stop every command they left running. */
    async close() {
      const closing = [...sessions].map((session) => session.close());
      io.disconnectSockets(true);
      await Promise.allSettled(closing);
      await new Promise((resolve) => io.close(() => resolve()));
    },
  };
}

function clientAddress(socket) {
  return socket.handshake.headers['x-forwarded-for'] ?? socket.handshake.address;
}
