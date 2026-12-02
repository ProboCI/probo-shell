import Docker from 'dockerode';
import { loadConfig, resolveSettings } from './lib/config.js';
import { createLogger } from './lib/logger.js';
import { createMotd } from './lib/motd.js';
import { createShellServer } from './lib/server.js';

process.title = 'probo-shell';

let settings;
try {
  settings = resolveSettings(await loadConfig());
}
catch (error) {
  console.error(`probo-shell: ${error.message}`);
  process.exit(1);
}

const log = createLogger(settings.logging);
const docker = new Docker(settings.docker);
const motd = createMotd({ settings: settings.motd, log: log.child({ component: 'motd' }) });
const shell = createShellServer({ settings, docker, log, motd });
motd.start();

process.on('unhandledRejection', (error) => {
  log.error({ err: error }, 'unhandled promise rejection');
});
process.on('uncaughtException', (error) => {
  console.error(error);
  log.fatal({ err: error }, 'uncaught exception');
  process.exit(1);
});

let stopping = false;
async function shutdown(signal) {
  if (stopping) return;
  stopping = true;
  log.info({ signal, sessions: shell.sessions.size }, 'shutting down');
  // Docker sends SIGKILL 10s after SIGTERM by default.
  setTimeout(() => process.exit(1), 8000).unref();
  motd.stop();
  await shell.close();
  process.exit(0);
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

try {
  const address = await shell.listen(settings.port, settings.host);
  log.info({ host: address.address, port: address.port }, 'probo-shell listening');
}
catch (error) {
  log.fatal({ err: error }, 'could not start server');
  process.exit(1);
}
