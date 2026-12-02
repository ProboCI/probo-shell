# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What This Is

Probo Shell is a terminal in the browser for Probo CI build containers. probo-web links to it with a JWT. The server verifies the JWT and runs the requested operation (bash, a log tail, drush watchdog) in the build's container with a TTY through the Docker Engine API.

## Commands

- **Install:** `npm install`
- **Test:** `npm test` (node:test; the integration tests need Docker and skip without it)
- **Run locally:** `./bin/startup-local.sh` or `npm start` (both use `./shell.yaml`, which must set `shellSecret`)
- **Run in production (Docker):** `./bin/startup.sh` (uses `/etc/probo/shell.yaml`)
- **Build Docker image:** `docker build -t probo-shell .`

## Architecture

ES modules on Node 22+, with no build step. Browser libraries are served straight from `node_modules`.

- `app.js`: entrypoint. Loads config, creates the logger and the dockerode client, starts the server, and handles SIGTERM/SIGINT (closes every session, then exits).
- `lib/server.js`: Express (static files, `/wetty/vendor/*` from node_modules, `/healthz`) plus Socket.IO at `/wetty/socket.io`. A Socket.IO middleware checks the token and operation before connecting, and errors reach the client as `connect_error`. Each connection gets one `ShellSession`.
- `lib/session.js`: one exec session. Inspects the container by exact name, starts it if stopped, and runs `docker exec` with a TTY and `ConsoleSize` through the API. Input that arrives before the stream is ready is buffered.
- `lib/auth.js`: verifies tokens with `algorithms: ['HS256']`. probo-web's payload is `{ data: JSON.stringify({ containerName, buildId, projectId, organizationId, user }) }`.
- `lib/operations.js`: maps `op` to the configured command and applies `log-length` (validated as digits or `all`).
- `lib/config.js`: `yaml-config-loader` layering (defaults.yaml → env → `-c` files → `--key=value`), then `resolveSettings()` validates and fills in nested defaults.
- `lib/motd.js`: message of the day. Polls `motd.url` (format: `docs/motd.schema.json`, the contract with Gizmo) on a timer, keeps the last good copy, and cleans text so it can't carry terminal escape sequences. `current()` combines the result with `motd.text` and filters by `startsAt`/`endsAt`. The server emits it on connect, before the session starts, so it appears above the prompt.
- `public/wetty/shell.js`: xterm.js client. Sends `{ query: location.search, cols, rows }` as the Socket.IO `auth` payload.

Socket events: client → server `input` (string), `resize` ({cols, rows}). Server → client `motd` ([{level, text}]), `output`, `status`, `exit` ({code}), `session-error` (message).

## Key Details

- **Wire contract with probo-web** (`probo-web/server/lib/shell.js`): the page URL is `<shellUrl>?auth=<jwt>&op=<op>[&log-length=n]`. Keep the token shape, the query parameter names, and the `/wetty/socket.io` path stable.
- **Process cleanup:** Docker leaves exec'd processes running when the attach stream closes (moby/moby#9098). Commands therefore run through `sh -c 'echo $$ > pidfile; exec "$@"'`, and `ShellSession.close()` runs a second exec that sends SIGHUP and then SIGKILL to that PID. This requires `/bin/sh` and a writable `/tmp` in the build container. The integration tests check for leftover processes. Keep them passing.
- yaml-config-loader replaces top-level keys rather than merging them (for example, a `logging:` block in shell.yaml replaces the defaults), so `resolveSettings()` must default every nested field.
- The server refuses to start while `shellSecret` is the `SECRET` placeholder.
- If you change what the motd feed accepts, update `docs/motd.schema.json` too. A test checks that the schema's `examples` parse.
- `sanitizeStrings` is cosmetic. Users have a full shell, and matches split across output chunks are missed.
- Docker API version is pinned at `v1.44` (Docker 29+).
- There is no package lockfile (removed deliberately). Use `npm install --no-package-lock` locally to keep it that way.
