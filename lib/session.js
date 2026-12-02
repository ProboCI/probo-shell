import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { StringDecoder } from 'node:string_decoder';

/** An error whose message is safe to show to the person using the shell. */
export class SessionError extends Error {}

// Docker has no API to stop an exec'd process, and closing the attach stream
// leaves it running inside the container (moby/moby#9098). So the command is
// started through this wrapper, which records its PID (`exec` keeps the same
// PID) for close() to hang up. $0 is the pidfile path; "$@" is the command.
const WRAPPER = 'echo $$ > "$0" 2>/dev/null; exec "$@"';

// Sends SIGHUP, as a closed terminal would, then SIGKILL after 2 seconds.
// An interactive bash passes the SIGHUP on to its jobs.
const REAPER = `
p=$(cat "$0" 2>/dev/null); rm -f "$0"
case "$p" in ''|*[!0-9]*) exit 0;; esac
[ "$p" -gt 1 ] || exit 0
kill -HUP "$p" 2>/dev/null || exit 0
for i in 1 2 3 4 5 6 7 8 9 10; do kill -0 "$p" 2>/dev/null || exit 0; sleep 0.2; done
kill -KILL "$p" 2>/dev/null
exit 0
`;

const MAX_PENDING_INPUT = 64 * 1024;

/**
 * One interactive command running in a build container through the Docker
 * exec API, with a TTY.
 *
 * Events: 'status' (message), 'output' (string), 'exit' (exit code or null).
 * 'exit' fires when the command ends on its own, not after close().
 */
export class ShellSession extends EventEmitter {
  #docker;
  #containerName;
  #command;
  #log;
  #cols;
  #rows;
  #pidFile = `/tmp/.probo-shell-${randomUUID()}.pid`;
  #decoder = new StringDecoder('utf8');
  #exec = null;
  #stream = null;
  #pendingInput = [];
  #pendingBytes = 0;
  #startPromise = null;
  #cleanupPromise = null;
  #closed = false;

  constructor({ docker, containerName, command, cols = 80, rows = 24, log }) {
    super();
    this.#docker = docker;
    this.#containerName = containerName;
    this.#command = command;
    this.#cols = cols;
    this.#rows = rows;
    this.#log = log;
  }

  /** Find the container, start it if it is stopped, and start the command. */
  start() {
    this.#startPromise ??= this.#start();
    return this.#startPromise;
  }

  async #start() {
    const container = this.#docker.getContainer(this.#containerName);

    let info;
    try {
      info = await container.inspect();
    }
    catch (error) {
      if (error.statusCode === 404) {
        throw new SessionError('This build\'s container no longer exists. The build may have been reaped.');
      }
      throw error;
    }
    if (info.State?.Paused) {
      throw new SessionError('This build\'s container is paused.');
    }
    if (!info.State?.Running) {
      this.emit('status', 'Starting the build container...');
      this.#log.info('starting stopped container');
      try {
        await container.start();
      }
      catch (error) {
        // 304: something else started it in the meantime.
        if (error.statusCode !== 304) throw error;
      }
    }
    if (this.#closed) return;

    const consoleSize = [this.#rows, this.#cols];
    this.#exec = await container.exec({
      Cmd: ['/bin/sh', '-c', WRAPPER, this.#pidFile, ...this.#command],
      AttachStdin: true,
      AttachStdout: true,
      AttachStderr: true,
      Tty: true,
      Env: ['TERM=xterm-256color'],
      ConsoleSize: consoleSize,
    });
    if (this.#closed) return;

    const stream = await this.#exec.start({ hijack: true, stdin: true, Tty: true, ConsoleSize: consoleSize });
    this.#stream = stream;
    stream.on('data', (chunk) => {
      const text = this.#decoder.write(chunk);
      if (text) this.emit('output', text);
    });
    stream.on('error', (error) => this.#log.warn({ err: error }, 'exec stream error'));
    stream.on('close', () => this.#onStreamClosed());
    if (this.#closed) {
      stream.destroy();
      return;
    }

    for (const data of this.#pendingInput) {
      stream.write(data);
    }
    this.#pendingInput = [];
    this.#pendingBytes = 0;
  }

  /** Send keystrokes or pasted text. Input sent before start() finishes is held until then. */
  write(data) {
    if (this.#closed) return;
    if (this.#stream) {
      this.#stream.write(data);
    }
    else if (this.#pendingBytes + data.length <= MAX_PENDING_INPUT) {
      this.#pendingInput.push(data);
      this.#pendingBytes += data.length;
    }
  }

  resize(cols, rows) {
    if (this.#closed || (cols === this.#cols && rows === this.#rows)) return;
    this.#cols = cols;
    this.#rows = rows;
    if (this.#stream) {
      this.#exec.resize({ h: rows, w: cols }).catch((error) => {
        this.#log.debug({ err: error }, 'resize failed');
      });
    }
  }

  /**
   * End the session and stop the command if it is still running. Safe to call
   * more than once and at any point, including while start() is in progress.
   */
  close() {
    if (!this.#closed) {
      this.#closed = true;
      this.#stream?.destroy();
      const started = this.#startPromise ?? Promise.resolve();
      this.#cleanupPromise = started.catch(() => {}).then(() => this.#cleanup());
    }
    return this.#cleanupPromise;
  }

  async #onStreamClosed() {
    const rest = this.#decoder.end();
    if (rest) this.emit('output', rest);
    if (this.#closed) return;

    // The command ended on its own (or the container stopped).
    let exitCode = null;
    try {
      exitCode = (await this.#exec.inspect()).ExitCode;
    }
    catch {
      // The container may be gone.
    }
    this.close();
    this.emit('exit', exitCode);
  }

  async #cleanup() {
    if (!this.#exec) return;
    try {
      const { Running } = await this.#exec.inspect();
      // If the command already exited only the pidfile is left; don't signal a PID that may have been reused.
      const script = Running ? REAPER : 'rm -f "$0"';
      await this.#runQuietly(['/bin/sh', '-c', script, this.#pidFile]);
      if (Running) this.#log.info('stopped command left running by closed session');
    }
    catch (error) {
      if (error.statusCode !== 404 && error.statusCode !== 409) {
        this.#log.warn({ err: error }, 'could not clean up exec session');
      }
    }
  }

  async #runQuietly(cmd) {
    const exec = await this.#docker.getContainer(this.#containerName).exec({
      Cmd: cmd,
      AttachStdout: true,
      AttachStderr: true,
    });
    const stream = await exec.start({});
    await new Promise((resolve) => {
      stream.on('error', resolve);
      stream.on('close', resolve);
      stream.on('end', resolve);
      stream.resume();
    });
  }
}
