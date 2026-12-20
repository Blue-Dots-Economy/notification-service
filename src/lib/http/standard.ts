import { randomUUID } from 'node:crypto';
import { STATUS_CODES } from 'node:http';
import type { FastifyError, FastifyInstance, FastifyServerOptions } from 'fastify';
import { sendProblem } from './problem';

/** A caller's X-Request-Id is kept only if it is short and from this charset. */
const SAFE_REQUEST_ID = /^[A-Za-z0-9._:-]{1,128}$/;

/** W3C Trace Context `traceparent`; group 1 is the trace id. */
const TRACEPARENT = /^[0-9a-f]{2}-([0-9a-f]{32})-([0-9a-f]{16})-[0-9a-f]{2}$/;

/**
 * Log paths never written. Fastify's request serializer logs no headers today;
 * these hold if a log line ever carries headers or a job. Recipients (`to`) are
 * personal data and never logged.
 */
export const LOG_REDACT_PATHS = [
  'req.headers.authorization',
  'req.headers["x-ns-signature"]',
  'req.headers["x-ns-key"]',
  'req.headers["x-ns-nonce"]',
  'headers.authorization',
  'headers["x-ns-signature"]',
  'headers["x-ns-key"]',
  'headers["x-ns-nonce"]',
  'to',
  '*.to',
  'recipients',
  '*.recipients',
];

/** The caller's X-Request-Id when it is safe to echo, else a fresh UUID. */
export function requestIdFrom(header: unknown): string {
  return typeof header === 'string' && SAFE_REQUEST_ID.test(header) ? header : randomUUID();
}

/** The trace id of a well-formed W3C traceparent (all-zero ids are invalid), else undefined. */
export function traceIdFrom(header: unknown): string | undefined {
  if (typeof header !== 'string') return undefined;
  const m = TRACEPARENT.exec(header);
  if (!m || /^0+$/.test(m[1]!) || /^0+$/.test(m[2]!) || header.startsWith('ff')) return undefined;
  return m[1];
}

type LoggerOption = boolean | Record<string, unknown>;

/** Fastify options for request ids and log redaction. `logger` may add pino options (a test stream). */
export function serverOptions(logger: LoggerOption = true): FastifyServerOptions {
  return {
    logger: logger === false ? false : { ...(logger === true ? {} : logger), redact: LOG_REDACT_PATHS },
    // requestIdHeader:false so genReqId always runs and can refuse an unsafe value.
    // Fastify logs the id as `reqId` (its default label).
    requestIdHeader: false,
    genReqId: (req) => requestIdFrom(req.headers['x-request-id']),
  };
}

/**
 * Request id echo, trace id logging, and the error and not-found handlers.
 * Call on the root instance before any route plugin is registered.
 */
export function registerApiStandard(app: FastifyInstance): void {
  app.addHook('onRequest', async (req, reply) => {
    void reply.header('x-request-id', req.id);
    // Only the trace id is logged, so logs join the caller's trace. The header
    // is never forwarded to a provider.
    const traceId = traceIdFrom(req.headers.traceparent);
    if (traceId) req.log = req.log.child({ trace_id: traceId });
  });

  // Errors no route answered itself: body parsing (415, 413, bad JSON) and crashes.
  // Fields Fastify's default handler sent (statusCode, error, message, code) are kept.
  app.setErrorHandler<FastifyError>((err, req, reply) => {
    const status = typeof err.statusCode === 'number' && err.statusCode >= 400 && err.statusCode < 600 ? err.statusCode : 500;
    const title = STATUS_CODES[status] ?? 'Error';
    if (status >= 500) {
      // The body never carries the internal message: it can name hosts, SQL or a recipient.
      req.log.error({ err }, 'request failed');
      return sendProblem(reply, status, { error: title, code: 'INTERNAL_ERROR', extra: { statusCode: status } });
    }
    return sendProblem(reply, status, {
      error: title,
      code: err.code ?? undefined,
      message: err.message,
      extra: { statusCode: status },
    });
  });

  app.setNotFoundHandler((req, reply) =>
    sendProblem(reply, 404, {
      error: 'Not Found',
      code: 'NOT_FOUND',
      message: `Route ${req.method}:${req.url.split('?')[0]} not found`,
      extra: { statusCode: 404 },
    }),
  );
}
