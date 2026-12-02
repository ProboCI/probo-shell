# Probo Shell

Probo Shell is a terminal in the browser for Probo CI build containers. From a build's page in the Probo dashboard, users can open a shell in the build's container or follow its logs to debug the build. It started as a fork of [Wetty](https://github.com/krishnasrinivas/wetty) and now uses [xterm.js](https://xtermjs.org/) in the browser and the Docker Engine API on the server.

## How It Works

1. probo-web creates a short-lived JWT naming the build's container and links to Probo Shell: `https://shell.example.com/?auth=<token>&op=bash`.
2. The page opens a Socket.IO connection at `/wetty/socket.io` and passes along its query string and terminal size.
3. The server checks the token (HS256, shared `shellSecret`) and the requested operation before anything starts. A bad, expired, or unknown request is refused, and the reason is shown in the terminal.
4. The server finds the container by its exact name, starts it if it is stopped, and runs the operation's command with a TTY through the Docker exec API.
5. Keystrokes, resizes, and output pass between the browser and the container. Output is run through `sanitizeStrings` first.
6. When the browser disconnects, the server hangs up the command (SIGHUP, then SIGKILL) so nothing is left running in the container. Docker does not do this itself.

## Operations

The `op` query parameter picks the command to run. It defaults to `bash`.

| Operation | Description |
|---|---|
| `bash` | Interactive bash shell |
| `log.apache.access` | Follow the Apache access log |
| `log.apache.error` | Follow the Apache error log |
| `log.mysql.error` | Follow the MySQL error log |
| `log.drupal.watchdog` | Drush watchdog log viewer |
| `log.php.error` | Follow the PHP error log |

`log-length` sets how many lines `tail` operations start with (`all` shows the whole file) and is passed to drush as `--count`. It must be a number or `all`.

Operations are defined in configuration and can be changed or added to. A config file that sets `operations` replaces the whole default list.

## Setup

### Prerequisites

- Node.js 22 or later
- Access to the Docker socket (`/var/run/docker.sock`). The Docker CLI is not needed.

### Install

```
npm install
```

### Configuration

Configuration is loaded in layers, with later layers winning: `defaults.yaml`, then environment variables (`SHELL_SECRET` becomes `shellSecret`), then each `-c <file or directory>` in order. Top-level keys are replaced, not merged: a file that sets `logging:` replaces the whole default `logging` block, though missing values within it still fall back to the defaults below.

| Setting | Description | Default |
|---|---|---|
| `shellSecret` | JWT secret shared with probo-web. **Required**: the server will not start with the `SECRET` placeholder. | none |
| `shellAuthQuery` | Query parameter that carries the token | `auth` |
| `server.port` | HTTP port | `3015` |
| `server.host` | Address to listen on. Use `127.0.0.1` to accept only local connections, for example from a reverse proxy on the same host. | `0.0.0.0` |
| `dockerConfig` | Options for [dockerode](https://github.com/apocas/dockerode), such as `socketPath` and `version` | `/var/run/docker.sock`, `v1.44` |
| `operations` | Map of operation names to commands (lists of strings) | See `defaults.yaml` |
| `sanitizeStrings` | `pattern` / `replacement` pairs applied to output (case-insensitive regex). This is cosmetic, not a security control. | See `defaults.yaml` |
| `logging.enabled` | Write logs to a rotating file instead of stdout | `false` |
| `logging.level` | `debug`, `info`, `warn`, or `error` | `info` |
| `logging.path` | Log file path. The directory is created if missing. | `/var/log/probo-shell/probo-shell.log` |
| `logging.period` | Rotation period, such as `1d` or `1h` | `1d` |
| `logging.count` | Number of rotated files to keep | `7` |

Every session is logged with its container, build, project, organization, user ID and name, client address, operation, and how it ended.

For local development, create a `shell.yaml` file (gitignored) with at least a `shellSecret`.

### Run Locally

```
./bin/startup-local.sh
```

This is the same as `npm start`. Both use `./shell.yaml`.

### Run in Docker

```
docker build -t probo-shell .
docker run -v /var/run/docker.sock:/var/run/docker.sock \
  -v /path/to/config:/etc/probo -p 3015:3015 probo-shell
```

The image reads `/etc/probo/shell.yaml`. It has no native modules and no Docker CLI, so it builds as-is for amd64 and arm64.

`GET /healthz` returns 200 when the server can reach Docker and 503 when it cannot.

On SIGTERM the server disconnects everyone, stops their commands, and exits within 8 seconds.

## Tests

```
npm test
```

Unit tests cover tokens, operations, sanitizing, and configuration. Integration tests run real sessions against a throwaway Alpine container. They need Docker and are skipped when it is unavailable.

## Project Structure

```
app.js               Entrypoint: config, logging, server start, graceful shutdown
lib/config.js        Layered YAML config and validation
lib/auth.js          Shell token verification (wire contract with probo-web)
lib/operations.js    op / log-length -> command
lib/session.js       One TTY exec session in a container, including cleanup
lib/server.js        Express (static files, /healthz) + Socket.IO
lib/sanitize.js      Output scrubbing
lib/logger.js        Bunyan logger (stdout or rotating file)
public/              Browser client (xterm.js, served from node_modules)
defaults.yaml        Default configuration
bin/probo-shell      CLI entrypoint (-c <config>)
bin/startup.sh       Container startup (reads /etc/probo/shell.yaml)
test/                node:test unit and Docker integration tests
```
