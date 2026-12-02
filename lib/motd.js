import { Buffer } from 'node:buffer';

// Message of the day: a fixed `motd.text` from config plus messages polled
// from `motd.url`. The feed format is documented in docs/motd.schema.json.

export const MOTD_LEVELS = ['info', 'warning', 'critical'];
export const MAX_SHOWN = 5;
export const MAX_TEXT_LENGTH = 1000;
const MAX_STORED = 50;
const MAX_BODY_BYTES = 64 * 1024;
const FETCH_TIMEOUT_MS = 5000;

// RFC 3339 / ISO 8601 date-time that states its time zone.
const DATE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})$/i;
// CSI (ESC [ ... final) and OSC (ESC ] ... BEL or ESC \) sequences, then any other two-byte escape.
const ESCAPE_SEQUENCE = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)?|\x1b[\s\S]?/g;
// C0 controls other than newline, DEL, and C1 controls.
const CONTROL = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/g;

/**
 * Make text from the feed safe to write to a terminal: plain text with
 * newlines only, no escape sequences, at most MAX_TEXT_LENGTH characters.
 */
export function cleanText(text) {
  const cleaned = text
    .replace(/\r\n?/g, '\n')
    .replace(/\t/g, '    ')
    .replace(ESCAPE_SEQUENCE, '')
    .replace(CONTROL, '')
    .split('\n')
    .map((line) => line.trimEnd())
    .join('\n')
    .replace(/^\n+|\n+$/g, '');
  const characters = [...cleaned];
  return characters.length > MAX_TEXT_LENGTH ? `${characters.slice(0, MAX_TEXT_LENGTH - 1).join('')}…` : cleaned;
}

function parseTime(value, name) {
  if (value == null) return null;
  if (typeof value !== 'string' || !DATE_TIME.test(value) || Number.isNaN(Date.parse(value))) {
    throw new Error(`"${name}" must be a date-time with a time zone, such as 2026-12-05T02:00:00Z`);
  }
  return Date.parse(value);
}

function parseMessage(entry) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    throw new Error('must be an object');
  }
  if (typeof entry.text !== 'string') {
    throw new Error('"text" must be a string');
  }
  const text = cleanText(entry.text);
  if (!text) {
    throw new Error('"text" is empty');
  }
  const level = entry.level ?? 'info';
  if (!MOTD_LEVELS.includes(level)) {
    throw new Error(`"level" must be one of: ${MOTD_LEVELS.join(', ')}`);
  }
  const startsAt = parseTime(entry.startsAt, 'startsAt');
  const endsAt = parseTime(entry.endsAt, 'endsAt');
  return { level, text, startsAt, endsAt };
}

/**
 * Parse a feed body. Throws if the feed as a whole is malformed; individual
 * bad messages are left out and described in `problems`.
 */
export function parseMotdFeed(feed) {
  if (!feed || typeof feed !== 'object' || !Array.isArray(feed.messages)) {
    throw new Error('expected a JSON object with a "messages" array');
  }
  const messages = [];
  const problems = [];
  feed.messages.slice(0, MAX_STORED).forEach((entry, index) => {
    try {
      messages.push(parseMessage(entry));
    }
    catch (error) {
      problems.push(`messages[${index}] ${error.message}`);
    }
  });
  return { messages, problems };
}

async function readBody(response) {
  if (!response.body) return '';
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_BODY_BYTES) {
      await reader.cancel();
      throw new Error(`response is larger than ${MAX_BODY_BYTES} bytes`);
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/**
 * Keeps the current message of the day. With a `url`, it fetches the feed
 * right away and then every `refreshMs`. If a fetch fails, the last messages
 * received are kept. A terminal never waits on the feed.
 */
export function createMotd({ settings, log, fetch = globalThis.fetch }) {
  const fixed = settings.text ? [{ level: 'info', text: cleanText(settings.text), startsAt: null, endsAt: null }] : [];
  // Never log the query string; it may hold a token.
  const source = settings.url ? `${new URL(settings.url).origin}${new URL(settings.url).pathname}` : null;
  let fetched = [];
  let failing = false;
  let lastProblems = '';
  let timer = null;
  let stopped = false;

  async function fetchFeed() {
    const response = await fetch(settings.url, {
      headers: { Accept: 'application/json', 'User-Agent': 'probo-shell', ...settings.headers },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (response.status === 204) return [];
    if (!response.ok) throw new Error(`HTTP ${response.status}`);

    let feed;
    try {
      feed = JSON.parse(await readBody(response));
    }
    catch (error) {
      throw error instanceof SyntaxError ? new Error('response is not valid JSON') : error;
    }
    const { messages, problems } = parseMotdFeed(feed);
    const problemKey = problems.join('\n');
    if (problemKey && problemKey !== lastProblems) {
      log.warn({ source, problems }, 'skipped invalid motd messages');
    }
    lastProblems = problemKey;
    return messages;
  }

  async function refresh() {
    try {
      const messages = await fetchFeed();
      if (failing || JSON.stringify(messages) !== JSON.stringify(fetched)) {
        log.info({ source, count: messages.length }, 'motd updated');
      }
      fetched = messages;
      failing = false;
    }
    catch (error) {
      // Log once per outage, not on every poll.
      if (!failing) {
        log.warn({ source, err: error }, 'could not fetch motd; keeping the last messages received');
      }
      failing = true;
    }
  }

  return {
    refresh,

    start() {
      if (!settings.url) return;
      const poll = async () => {
        await refresh();
        if (stopped) return;
        timer = setTimeout(poll, settings.refreshMs);
        timer.unref();
      };
      poll();
    },

    stop() {
      stopped = true;
      clearTimeout(timer);
    },

    /** The messages to show in a terminal opened at `now`. */
    current(now = Date.now()) {
      return [...fixed, ...fetched]
        .filter(({ startsAt, endsAt }) => (startsAt == null || startsAt <= now) && (endsAt == null || now < endsAt))
        .slice(0, MAX_SHOWN)
        .map(({ level, text }) => ({ level, text }));
    },
  };
}
