import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import jwt from 'jsonwebtoken';
import { AuthError, auditFields, verifyShellToken } from '../lib/auth.js';
import { loadConfig, resolveSettings } from '../lib/config.js';
import { OperationError, buildCommand } from '../lib/operations.js';
import { createSanitizer } from '../lib/sanitize.js';

const SECRET = 'test-secret';

// Mirrors probo-web's server/lib/shell.js createBuildToken().
function probowebToken(data, options = { expiresIn: '1h' }, secret = SECRET) {
  return jwt.sign({ data: JSON.stringify(data) }, secret, options);
}

describe('verifyShellToken', () => {
  const build = { containerName: 'probo--org.repo--12--abc-123', buildId: 'abc-123', user: { id: 7, name: 'dev' } };

  it('accepts a token shaped like probo-web issues', () => {
    assert.deepEqual(verifyShellToken(probowebToken(build), SECRET), build);
  });

  it('rejects missing, forged, expired and unsigned tokens', () => {
    assert.throws(() => verifyShellToken(null, SECRET), /missing/);
    assert.throws(() => verifyShellToken(probowebToken(build, {}, 'other'), SECRET), /invalid/);
    assert.throws(() => verifyShellToken(probowebToken(build, { expiresIn: -10 }), SECRET), /expired/);
    const unsigned = jwt.sign({ data: JSON.stringify(build) }, null, { algorithm: 'none' });
    assert.throws(() => verifyShellToken(unsigned, SECRET), AuthError);
  });

  it('rejects container names that are not plain Docker names', () => {
    for (const containerName of ['', '../images/x', 'a/b', '-leading-dash', 42]) {
      assert.throws(() => verifyShellToken(probowebToken({ containerName }), SECRET), AuthError, String(containerName));
    }
  });

  it('logs who and what, not the whole user object', () => {
    const fields = auditFields({ ...build, user: { id: 7, name: 'dev', token: 'oauth-secret' } });
    assert.equal(fields.userId, 7);
    assert.ok(!JSON.stringify(fields).includes('oauth-secret'));
  });
});

describe('buildCommand', () => {
  const operations = {
    bash: ['bash'],
    'log.apache.error': ['tail', '-F', '/var/log/apache2/error.log'],
    'log.drupal.watchdog': ['drush', '--root=/var/www/html', 'watchdog-show', '--full', '--tail'],
  };

  it('defaults to bash and copies the configured command', () => {
    const command = buildCommand(operations, null, null);
    assert.deepEqual(command, ['bash']);
    command.push('mutated');
    assert.deepEqual(operations.bash, ['bash']);
  });

  it('adds tail line counts', () => {
    assert.deepEqual(buildCommand(operations, 'log.apache.error', '50'), ['tail', '-n', '50', '-F', '/var/log/apache2/error.log']);
    assert.deepEqual(buildCommand(operations, 'log.apache.error', 'all'), ['tail', '-n', '+1', '-F', '/var/log/apache2/error.log']);
  });

  it('adds a watchdog count after watchdog-show', () => {
    assert.deepEqual(
      buildCommand(operations, 'log.drupal.watchdog', '20'),
      ['drush', '--root=/var/www/html', 'watchdog-show', '--count', '20', '--full', '--tail'],
    );
  });

  it('rejects unknown operations, including inherited property names', () => {
    for (const op of ['nope', 'constructor', '__proto__', 'hasOwnProperty']) {
      assert.throws(() => buildCommand(operations, op, null), OperationError, op);
    }
  });

  it('rejects log lengths that could become extra arguments', () => {
    for (const length of ['-f', '10 --pid=1', '1e9', 'ALL', '12345678']) {
      assert.throws(() => buildCommand(operations, 'log.apache.error', length), OperationError, length);
    }
  });
});

describe('createSanitizer', () => {
  it('applies the default rules', async () => {
    const settings = resolveSettings({ ...(await loadConfig([], {})), shellSecret: 'x' });
    const sanitize = createSanitizer(settings.sanitizeRules);
    assert.equal(sanitize('root@probo-container-ab12: ~'), 'root@probo-shell: ~');
    assert.equal(sanitize('listening on 127.0.0.1:8080'), 'listening on <*****>');
    assert.equal(sanitize('127a0b0c1:80 is not an address'), '127a0b0c1:80 is not an address');
  });

  it('fails fast on a bad pattern', () => {
    assert.throws(() => createSanitizer([{ pattern: '(' }]), /sanitizeStrings\[0\]/);
  });
});

describe('config', () => {
  it('layers defaults, environment, then config files', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'probo-shell-test-'));
    const file = path.join(dir, 'shell.yaml');
    fs.writeFileSync(file, 'server.port: 4000\nlogging:\n  enabled: false\n');
    const config = await loadConfig(['-c', file], { SHELL_SECRET: 'from-env' });
    const settings = resolveSettings(config);
    assert.equal(settings.secret, 'from-env');
    assert.equal(settings.port, 4000);
    assert.equal(settings.host, '0.0.0.0');
    // A file's `logging:` block replaces the default one; nested defaults still apply.
    assert.equal(settings.logging.level, 'info');
    assert.ok(Object.hasOwn(settings.operations, 'log.apache.error'));
    fs.rmSync(dir, { recursive: true });
  });

  it('refuses to run with the placeholder secret', async () => {
    const config = await loadConfig([], {});
    assert.throws(() => resolveSettings(config), /shellSecret is not set/);
  });

  it('rejects malformed operations', () => {
    assert.throws(() => resolveSettings({ shellSecret: 'x', operations: { bash: 'bash' } }), /operations\.bash/);
  });
});
