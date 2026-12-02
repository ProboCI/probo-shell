import fs from 'node:fs';
import path from 'node:path';
import bunyan from 'bunyan';

/**
 * Log to a rotating file when `logging.enabled` is set, otherwise to stdout.
 */
export function createLogger(logging) {
  let stream;
  if (logging.enabled) {
    fs.mkdirSync(path.dirname(logging.path), { recursive: true });
    stream = {
      type: 'rotating-file',
      path: logging.path,
      period: logging.period,
      count: logging.count,
    };
  }
  else {
    stream = { stream: process.stdout };
  }
  return bunyan.createLogger({
    name: 'probo-shell',
    level: logging.level,
    streams: [stream],
    serializers: bunyan.stdSerializers,
  });
}
