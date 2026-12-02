import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import Loader from 'yaml-config-loader';

const DEFAULTS_FILE = fileURLToPath(new URL('../defaults.yaml', import.meta.url));
const PLACEHOLDER_SECRETS = new Set(['', 'SECRET']);

/**
 * Load configuration in layers: defaults.yaml, then environment variables
 * (SHELL_SECRET -> shellSecret), then each `-c <file|dir>` in order, then any
 * other `--key=value` flags.
 *
 * yaml-config-loader replaces top-level keys rather than deep-merging them, so
 * a config file that sets `logging:` replaces the whole block. resolveSettings()
 * fills in nested defaults for that reason.
 */
export function loadConfig(argv = process.argv.slice(2), env = process.env) {
  const { values } = parseArgs({
    args: argv,
    options: { config: { type: 'string', short: 'c', multiple: true } },
    strict: false,
    allowPositionals: true,
  });
  const { config: files = [], ...overrides } = values;

  const loader = new Loader();
  loader.add(DEFAULTS_FILE);
  loader.addAndNormalizeObject({ ...env });
  for (const file of files) {
    loader.add(path.resolve(file));
  }
  loader.addAndNormalizeObject(overrides);

  return new Promise((resolve, reject) => {
    loader.load((error, config) => (error ? reject(error) : resolve(config)));
  });
}

/**
 * Turn the raw merged config into the validated settings the app uses.
 * Throws with a readable message if something required is missing or invalid.
 */
export function resolveSettings(config) {
  const logging = config.logging ?? {};
  const motd = config.motd ?? {};
  const settings = {
    secret: config.shellSecret == null ? '' : String(config.shellSecret),
    authQuery: config.shellAuthQuery || 'auth',
    port: Number(config['server.port'] ?? 3015),
    host: config['server.host'] || '0.0.0.0',
    docker: config.dockerConfig ?? {},
    operations: config.operations ?? {},
    sanitizeRules: config.sanitizeStrings ?? [],
    logging: {
      enabled: logging.enabled === true || logging.enabled === 'true',
      path: logging.path || '/var/log/probo-shell/probo-shell.log',
      period: logging.period || '1d',
      count: Number.parseInt(logging.count, 10) || 7,
      level: logging.level || 'info',
    },
    motd: {
      url: motd.url || null,
      headers: motd.headers ?? {},
      refreshMs: parseDuration(motd.refresh ?? '60s', 'motd.refresh'),
      text: motd.text == null ? '' : String(motd.text),
    },
  };

  if (PLACEHOLDER_SECRETS.has(settings.secret)) {
    throw new Error('shellSecret is not set. Configure it (or SHELL_SECRET) to match probo-web\'s shell secret.');
  }
  if (!Number.isInteger(settings.port) || settings.port < 0 || settings.port > 65535) {
    throw new Error(`server.port must be a port number, got "${config['server.port']}".`);
  }
  for (const [name, command] of Object.entries(settings.operations)) {
    if (!Array.isArray(command) || command.length === 0 || !command.every((part) => typeof part === 'string')) {
      throw new Error(`operations.${name} must be a non-empty list of strings.`);
    }
  }
  if (!Array.isArray(settings.sanitizeRules)) {
    throw new Error('sanitizeStrings must be a list.');
  }
  if (settings.motd.url) {
    let url;
    try {
      url = new URL(settings.motd.url);
    }
    catch {
      throw new Error(`motd.url is not a valid URL: "${settings.motd.url}".`);
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      throw new Error('motd.url must be an http or https URL.');
    }
  }
  const { headers } = settings.motd;
  if (typeof headers !== 'object' || Array.isArray(headers) || !Object.values(headers).every((value) => typeof value === 'string')) {
    throw new Error('motd.headers must be a map of header names to string values.');
  }
  if (settings.motd.refreshMs < 10_000) {
    throw new Error('motd.refresh must be at least 10s.');
  }
  return settings;
}

/** Parse `90`, `90s`, `5m` or `1h` (a bare number is seconds) into milliseconds. */
function parseDuration(value, name) {
  const match = /^(\d+)\s*(s|m|h)?$/.exec(String(value).trim());
  if (!match) {
    throw new Error(`${name} must be a duration such as 60s, 5m or 1h, got "${value}".`);
  }
  const unit = { s: 1000, m: 60_000, h: 3_600_000 }[match[2] ?? 's'];
  return Number(match[1]) * unit;
}
