/** An error whose message is safe to show to the person using the shell. */
export class OperationError extends Error {}

const LOG_LENGTH = /^(all|\d{1,7})$/;

/**
 * Turn the `op` and `log-length` query parameters into the command to run
 * inside the container, using the `operations` map from config.
 *
 * `log-length` adds `-n <lines>` to `tail` commands (`all` shows the whole
 * file) and `--count <lines>` after drush's `watchdog-show`.
 */
export function buildCommand(operations, opName, logLength) {
  const name = opName || 'bash';
  if (!Object.hasOwn(operations, name)) {
    throw new OperationError(`Unknown operation "${name}".`);
  }

  const command = [...operations[name]];
  if (logLength == null || logLength === '') {
    return command;
  }
  if (!LOG_LENGTH.test(logLength)) {
    throw new OperationError('log-length must be a number of lines or "all".');
  }

  if (command[0] === 'tail') {
    command.splice(1, 0, '-n', logLength === 'all' ? '+1' : logLength);
  }
  const watchdog = command.indexOf('watchdog-show');
  if (watchdog !== -1) {
    command.splice(watchdog + 1, 0, '--count', logLength);
  }
  return command;
}
