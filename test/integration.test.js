// End-to-end tests against a real Docker daemon: a throwaway Alpine container
// stands in for a Probo build. Skipped when Docker is not reachable.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import Docker from 'dockerode';
import jwt from 'jsonwebtoken';
import bunyan from 'bunyan';
import { io as connect } from 'socket.io-client';
import { createShellServer } from '../lib/server.js';

const SECRET = 'integration-secret';
const docker = new Docker();
const dockerAvailable = await docker.ping().then(() => true, () => false);
const containerName = `probo--itest--1--${randomBytes(4).toString('hex')}`;

const settings = {
  secret: SECRET,
  authQuery: 'auth',
  operations: {
    bash: ['sh'], // Alpine has no bash.
    'log.test': ['tail', '-F', '/tmp/test.log'],
  },
  sanitizeRules: [{ pattern: 'hidden-[a-z]+', replacement: '<gone>' }],
};

let motdMessages = [];
const motd = { current: () => motdMessages };

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const token = (data = { containerName }, options = { expiresIn: '5m' }) =>
  jwt.sign({ data: JSON.stringify(data) }, SECRET, options);

describe('probo-shell against Docker', { skip: !dockerAvailable && 'Docker is not available' }, () => {
  let shell;
  let url;
  const container = docker.getContainer(containerName);

  async function lingering() {
    const exec = await container.exec({ Cmd: ['ps', '-o', 'pid,args'], AttachStdout: true });
    const stream = await exec.start({});
    let out = '';
    stream.on('data', (chunk) => (out += chunk.toString('latin1')));
    await new Promise((resolve) => stream.on('end', resolve));
    return out.split('\n').filter((line) => /\b(sh|tail)\b/.test(line) && !/ps -o|sleep/.test(line));
  }

  async function assertNothingLeftRunning(timeout = 4000) {
    const deadline = Date.now() + timeout;
    let left = await lingering();
    while (left.length && Date.now() < deadline) {
      await sleep(200);
      left = await lingering();
    }
    assert.deepEqual(left, [], 'processes left running in the container');
  }

  function open(query, size = { cols: 100, rows: 30 }) {
    const socket = connect(url, {
      path: '/wetty/socket.io',
      auth: { query, ...size },
      transports: ['websocket'],
      reconnection: false,
    });
    const client = { socket, output: '', events: [] };
    socket.on('output', (data) => {
      if (!client.output) client.events.push(['first-output']);
      client.output += data;
    });
    for (const name of ['motd', 'status', 'exit', 'session-error', 'connect_error']) {
      socket.on(name, (payload) => client.events.push([name, payload]));
    }
    client.waitFor = async (predicate, timeout = 8000) => {
      const deadline = Date.now() + timeout;
      while (!predicate(client)) {
        if (Date.now() > deadline) assert.fail(`timed out; output so far: ${JSON.stringify(client.output)} events: ${JSON.stringify(client.events)}`);
        await sleep(50);
      }
    };
    return client;
  }

  before(async () => {
    const hasImage = await docker.getImage('alpine:3').inspect().then(() => true, () => false);
    if (!hasImage) {
      await docker.pull('alpine:3').then((stream) => new Promise((resolve) => docker.modem.followProgress(stream, resolve)));
    }
    // Init reaps orphaned children, as a real container's PID 1 would; `sleep` alone leaves zombies.
    await docker.createContainer({ name: containerName, Image: 'alpine:3', Cmd: ['sleep', 'infinity'], HostConfig: { Init: true } });
    const log = bunyan.createLogger({ name: 'probo-shell-test', level: 'fatal' });
    shell = createShellServer({ settings, docker, log, motd });
    const { port } = await shell.listen(0, '127.0.0.1');
    url = `http://127.0.0.1:${port}`;
  });

  after(async () => {
    await shell?.close();
    await container.remove({ force: true }).catch(() => {});
  });

  it('starts a stopped container and runs an interactive shell at the browser size', async () => {
    const client = open(`?auth=${token()}&op=bash`, { cols: 123, rows: 45 });
    await client.waitFor((c) => c.events.some(([name]) => name === 'status'));
    client.socket.emit('input', 'stty size; echo "ok-$((6*7))"\r');
    await client.waitFor((c) => c.output.includes('ok-42'));
    assert.match(client.output, /45 123/);

    client.socket.emit('resize', { cols: 90, rows: 20 });
    await sleep(300);
    client.socket.emit('input', 'stty size\r');
    await client.waitFor((c) => c.output.includes('20 90'));
    client.socket.disconnect();
    await assertNothingLeftRunning();
  });

  it('stops a log tail when the browser disconnects', async () => {
    const client = open(`?auth=${token()}&op=log.test`);
    await sleep(1500);
    assert.ok((await lingering()).some((line) => line.includes('tail')), 'tail should be running');
    client.socket.disconnect();
    await assertNothingLeftRunning();
  });

  it('stops a shell that is running a foreground job', async () => {
    const client = open(`?auth=${token()}`);
    client.socket.emit('input', 'tail -f /dev/null\r');
    await sleep(1500);
    assert.ok((await lingering()).some((line) => line.includes('tail')), 'tail should be running');
    client.socket.disconnect();
    await assertNothingLeftRunning();
  });

  it('leaves nothing behind when the browser leaves while the container is starting', async () => {
    await container.stop({ t: 0 });
    const client = open(`?auth=${token()}&op=log.test`);
    await client.waitFor((c) => c.events.some(([name]) => name === 'status'));
    client.socket.disconnect();
    await sleep(1500);
    await assertNothingLeftRunning();
  });

  it('stops running commands on server shutdown', async () => {
    const log = bunyan.createLogger({ name: 'probo-shell-test', level: 'fatal' });
    const other = createShellServer({ settings, docker, log });
    const { port } = await other.listen(0, '127.0.0.1');
    const socket = connect(`http://127.0.0.1:${port}`, {
      path: '/wetty/socket.io', auth: { query: `?auth=${token()}&op=log.test` }, transports: ['websocket'], reconnection: false,
    });
    await sleep(1500);
    assert.ok((await lingering()).some((line) => line.includes('tail')), 'tail should be running');
    await other.close();
    socket.close();
    await assertNothingLeftRunning(1000);
  });

  it('sends the message of the day before any output', async () => {
    motdMessages = [{ level: 'warning', text: 'Maintenance tonight' }];
    try {
      const client = open(`?auth=${token()}`);
      client.socket.emit('input', 'echo after-motd\r');
      await client.waitFor((c) => c.output.includes('after-motd'));
      const names = client.events.map(([name]) => name);
      assert.ok(names.indexOf('motd') !== -1 && names.indexOf('motd') < names.indexOf('first-output'), names.join(','));
      assert.deepEqual(client.events.find(([name]) => name === 'motd')[1], motdMessages);
      client.socket.disconnect();
    }
    finally {
      motdMessages = [];
    }
  });

  it('reports the exit and sanitizes output', async () => {
    const client = open(`?auth=${token()}`);
    client.socket.emit('input', 'echo hidden-value; exit 3\r');
    await client.waitFor((c) => c.events.some(([name]) => name === 'exit'));
    assert.match(client.output, /<gone>/);
    assert.doesNotMatch(client.output, /hidden-value/);
    assert.deepEqual(client.events.find(([name]) => name === 'exit'), ['exit', { code: 3 }]);
  });

  it('rejects bad tokens and unknown operations before starting anything', async () => {
    const cases = [
      ['?op=bash', /missing/],
      [`?auth=${token({ containerName }, { expiresIn: -1 })}`, /expired/],
      [`?auth=${jwt.sign({ data: JSON.stringify({ containerName }) }, 'wrong-secret')}`, /invalid/],
      [`?auth=${token()}&op=rm-rf`, /Unknown operation/],
      [`?auth=${token()}&op=log.test&log-length=-f`, /log-length/],
    ];
    for (const [query, message] of cases) {
      const client = open(query);
      await client.waitFor((c) => c.events.some(([name]) => name === 'connect_error'));
      assert.match(client.events.find(([name]) => name === 'connect_error')[1].message, message);
    }
  });

  it('explains when the build container is gone', async () => {
    const client = open(`?auth=${token({ containerName: 'probo--itest--1--doesnotexist' })}`);
    await client.waitFor((c) => c.events.some(([name]) => name === 'session-error'));
    assert.match(client.events.find(([name]) => name === 'session-error')[1], /no longer exists/);
  });

  it('serves the client page and its libraries', async () => {
    const page = await fetch(`${url}/?auth=x`);
    assert.equal(page.status, 200);
    assert.equal(page.headers.get('cache-control'), 'no-store');
    assert.match(page.headers.get('content-security-policy'), /default-src 'none'/);
    assert.equal(page.headers.get('referrer-policy'), 'no-referrer');
    for (const asset of ['/wetty/shell.js', '/wetty/shell.css', '/wetty/vendor/xterm.mjs', '/wetty/vendor/xterm.css',
      '/wetty/vendor/addon-fit.mjs', '/wetty/vendor/addon-web-links.mjs', '/wetty/socket.io/socket.io.esm.min.js']) {
      assert.equal((await fetch(url + asset)).status, 200, asset);
    }
    assert.equal((await fetch(`${url}/wetty/vendor/__proto__`)).status, 404);
    assert.equal((await fetch(`${url}/healthz`)).status, 200);
  });
});
