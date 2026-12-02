import assert from 'node:assert/strict';
import fs from 'node:fs';
import { describe, it } from 'node:test';
import { MAX_SHOWN, MAX_TEXT_LENGTH, cleanText, createMotd, parseMotdFeed } from '../lib/motd.js';
import { resolveSettings } from '../lib/config.js';

const schema = JSON.parse(fs.readFileSync(new URL('../docs/motd.schema.json', import.meta.url), 'utf8'));
const quietLog = { info() {}, warn() {} };

function recordingLog() {
  const entries = [];
  return { entries, info: (fields, msg) => entries.push(['info', msg, fields]), warn: (fields, msg) => entries.push(['warn', msg, fields]) };
}

// A stand-in for fetch that replays canned responses and records requests.
function fakeFetch(...responses) {
  const requests = [];
  const fetch = async (url, options) => {
    requests.push({ url, options });
    const next = responses.length > 1 ? responses.shift() : responses[0];
    if (next instanceof Error) throw next;
    if (typeof next === 'function') return next();
    const { status = 200, body } = next;
    return new Response(status === 204 ? null : typeof body === 'string' ? body : JSON.stringify(body), { status });
  };
  return { fetch, requests };
}

const settings = (overrides = {}) => ({ url: 'https://gizmo.example/motd?key=secret', headers: {}, refreshMs: 60000, text: '', ...overrides });

describe('cleanText', () => {
  it('removes escape sequences and control characters but keeps line breaks', () => {
    assert.equal(cleanText('\x1b]0;pwned\x07Hello \x1b[31mred\x1b[0m\r\nline\ttwo\x00\x9b'), 'Hello red\nline    two');
  });

  it('trims blank edges and caps the length', () => {
    assert.equal(cleanText('\n\n  hi  \n\n'), '  hi');
    const long = cleanText('x'.repeat(MAX_TEXT_LENGTH + 50));
    assert.equal([...long].length, MAX_TEXT_LENGTH);
    assert.ok(long.endsWith('…'));
  });
});

describe('parseMotdFeed', () => {
  it('accepts every example in docs/motd.schema.json', () => {
    for (const example of schema.examples) {
      const { messages, problems } = parseMotdFeed(example);
      assert.deepEqual(problems, []);
      assert.equal(messages.length, example.messages.length);
    }
  });

  it('skips invalid messages and says why, keeping the rest', () => {
    const { messages, problems } = parseMotdFeed({
      messages: [
        { text: 'ok' },
        { text: '' },
        { text: 'bad level', level: 'urgent' },
        { text: 'no zone', startsAt: '2026-12-05T02:00:00' },
        'just a string',
        { text: 'null fields are fine', level: null, startsAt: null, endsAt: null },
        { text: 'PHP date', endsAt: '2026-12-05T04:00:00+00:00' },
      ],
    });
    assert.deepEqual(messages.map((m) => m.text), ['ok', 'null fields are fine', 'PHP date']);
    assert.equal(messages[1].level, 'info');
    assert.equal(problems.length, 4);
    assert.match(problems.join('\n'), /messages\[2\] "level"/);
  });

  it('rejects a feed without a messages array', () => {
    for (const feed of [null, [], {}, { messages: 'hi' }]) {
      assert.throws(() => parseMotdFeed(feed), /messages/);
    }
  });
});

describe('createMotd', () => {
  it('fetches the feed with the configured headers', async () => {
    const { fetch, requests } = fakeFetch({ body: { messages: [{ text: 'Hello', level: 'warning' }] } });
    const motd = createMotd({ settings: settings({ headers: { Authorization: 'Bearer t' } }), log: quietLog, fetch });
    await motd.refresh();
    assert.deepEqual(motd.current(), [{ level: 'warning', text: 'Hello' }]);
    assert.equal(requests[0].options.headers.Authorization, 'Bearer t');
    assert.equal(requests[0].options.headers.Accept, 'application/json');
  });

  it('shows the fixed text first and only messages inside their time window', async () => {
    const at = (iso) => Date.parse(iso);
    const { fetch } = fakeFetch({ body: { messages: [
      { text: 'always' },
      { text: 'upcoming', startsAt: '2026-12-05T00:00:00Z' },
      { text: 'expired', endsAt: '2026-12-01T00:00:00Z' },
      { text: 'this week', startsAt: '2026-12-01T00:00:00Z', endsAt: '2026-12-08T00:00:00Z' },
    ] } });
    const motd = createMotd({ settings: settings({ text: 'Fixed notice' }), log: quietLog, fetch });
    await motd.refresh();
    assert.deepEqual(motd.current(at('2026-12-03T12:00:00Z')).map((m) => m.text), ['Fixed notice', 'always', 'this week']);
    assert.deepEqual(motd.current(at('2026-12-06T12:00:00Z')).map((m) => m.text), ['Fixed notice', 'always', 'upcoming', 'this week']);
    assert.deepEqual(motd.current(at('2026-12-08T00:00:00Z')).map((m) => m.text), ['Fixed notice', 'always', 'upcoming']);
  });

  it(`shows at most ${MAX_SHOWN} messages`, async () => {
    const { fetch } = fakeFetch({ body: { messages: Array.from({ length: 9 }, (_, i) => ({ text: `m${i}` })) } });
    const motd = createMotd({ settings: settings(), log: quietLog, fetch });
    await motd.refresh();
    assert.equal(motd.current().length, MAX_SHOWN);
  });

  it('keeps the last messages when the feed fails, and logs once per outage', async () => {
    const log = recordingLog();
    const { fetch } = fakeFetch(
      { body: { messages: [{ text: 'kept' }] } },
      { status: 500, body: 'oops' },
      new Error('connect ECONNREFUSED'),
      { body: 'not json' },
      { body: { nope: true } },
      { body: { messages: [{ text: 'new' }] } },
    );
    const motd = createMotd({ settings: settings(), log, fetch });
    for (let i = 0; i < 5; i++) {
      await motd.refresh();
      assert.deepEqual(motd.current().map((m) => m.text), ['kept']);
    }
    await motd.refresh();
    assert.deepEqual(motd.current().map((m) => m.text), ['new']);
    assert.equal(log.entries.filter(([level]) => level === 'warn').length, 1);
    assert.ok(!JSON.stringify(log.entries).includes('secret'), 'the query string is not logged');
  });

  it('clears the messages on 204 or an empty list', async () => {
    for (const empty of [{ status: 204 }, { body: { messages: [] } }]) {
      const { fetch } = fakeFetch({ body: { messages: [{ text: 'old' }] } }, empty);
      const motd = createMotd({ settings: settings(), log: quietLog, fetch });
      await motd.refresh();
      await motd.refresh();
      assert.deepEqual(motd.current(), []);
    }
  });

  it('refuses an oversized response', async () => {
    const huge = JSON.stringify({ messages: [{ text: 'x'.repeat(70 * 1024) }] });
    const { fetch } = fakeFetch({ body: { messages: [{ text: 'kept' }] } }, { body: huge });
    const motd = createMotd({ settings: settings(), log: quietLog, fetch });
    await motd.refresh();
    await motd.refresh();
    assert.deepEqual(motd.current().map((m) => m.text), ['kept']);
  });

  it('works with only fixed text and no feed', () => {
    const motd = createMotd({ settings: settings({ url: null, text: 'Local only' }), log: quietLog, fetch: () => assert.fail('no fetch') });
    motd.start();
    assert.deepEqual(motd.current(), [{ level: 'info', text: 'Local only' }]);
    motd.stop();
  });
});

describe('motd config', () => {
  const resolve = (motd) => resolveSettings({ shellSecret: 'x', motd });

  it('has sensible defaults when the block is missing', () => {
    assert.deepEqual(resolveSettings({ shellSecret: 'x' }).motd, { url: null, headers: {}, refreshMs: 60000, text: '' });
  });

  it('parses refresh durations', () => {
    assert.equal(resolve({ refresh: '5m' }).motd.refreshMs, 300000);
    assert.equal(resolve({ refresh: 90 }).motd.refreshMs, 90000);
    assert.throws(() => resolve({ refresh: '5s' }), /at least 10s/);
    assert.throws(() => resolve({ refresh: 'soon' }), /duration/);
  });

  it('rejects bad URLs and headers', () => {
    assert.throws(() => resolve({ url: 'not a url' }), /motd\.url/);
    assert.throws(() => resolve({ url: 'file:///etc/passwd' }), /http or https/);
    assert.throws(() => resolve({ headers: { 'X-Retries': 3 } }), /motd\.headers/);
  });
});
