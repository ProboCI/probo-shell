import jwt from 'jsonwebtoken';

// Docker's own container name rule. Also keeps the name from being able to
// address a different Docker API path when used in /containers/{name}.
const CONTAINER_NAME = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,254}$/;

/** An error whose message is safe to show to the person using the shell. */
export class AuthError extends Error {}

/**
 * Verify a shell token issued by probo-web (server/lib/shell.js) and return
 * the build data it grants access to.
 *
 * probo-web signs `{ data: JSON.stringify({ containerName, buildId, projectId,
 * organizationId, user, ... }) }` with HS256 and the shared shell secret.
 */
export function verifyShellToken(token, secret) {
  if (!token) {
    throw new AuthError('Authentication token missing.');
  }

  let claims;
  try {
    claims = jwt.verify(token, secret, { algorithms: ['HS256'] });
  }
  catch (error) {
    if (error.name === 'TokenExpiredError') {
      throw new AuthError('This shell link has expired. Open the shell again from the Probo dashboard.');
    }
    throw new AuthError('Authentication token invalid.');
  }

  let data = claims.data;
  if (typeof data === 'string') {
    try {
      data = JSON.parse(data);
    }
    catch {
      throw new AuthError('Authentication token invalid.');
    }
  }
  if (!data || typeof data.containerName !== 'string' || !CONTAINER_NAME.test(data.containerName)) {
    throw new AuthError('Authentication token invalid.');
  }
  return data;
}

/**
 * The parts of the token worth recording in an audit log entry. The token's
 * `user` is probo-web's whole session user object, so only identify the user
 * rather than logging all of it.
 */
export function auditFields(data) {
  const user = data.user ?? {};
  return {
    containerName: data.containerName,
    buildId: data.buildId,
    projectId: data.projectId,
    organizationId: data.organizationId,
    userId: user.id,
    userName: user.name ?? user.login ?? user.username,
  };
}
