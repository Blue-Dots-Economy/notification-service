import { FastifyReply } from 'fastify';
import { describeDbError } from '../lib/db/errors';
import { sendProblem } from '../lib/http/problem';
import { NetworkNotConfigured } from '../lib/network';
import { TemplateError } from '../lib/templates/errors';

/**
 * Map an admin-route failure to a response. Anything that is not a template
 * rule violation or missing network config is treated as a database failure:
 * it is logged only through `describeDbError` (a DrizzleQueryError message
 * embeds the SQL and every bound parameter, template bodies included) and
 * answered with a generic 503, so neither the log nor the body leaks it.
 */
export function sendAdminError(reply: FastifyReply, err: unknown): FastifyReply {
  if (err instanceof NetworkNotConfigured) {
    return sendProblem(reply, 503, { error: 'network_not_configured' });
  }
  if (err instanceof TemplateError) {
    const status = err.code === 'not_found' ? 404 : err.code === 'invalid_state' || err.code === 'template_in_use' ? 409 : 422;
    return sendProblem(reply, status, { error: err.code, message: err.message, ...(err.details ? { extra: { details: err.details } } : {}) });
  }
  reply.log.error(`admin request failed: ${describeDbError(err)}`);
  return sendProblem(reply, 503, { error: 'database_unavailable' });
}
