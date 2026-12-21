import { STATUS_CODES } from 'node:http';
import type { FastifyReply } from 'fastify';
import { z } from 'zod';

/** Base of every problem `type` URI (docs/standards/api-standard.md, Errors). */
export const PROBLEM_TYPE_BASE = 'https://docs.bluedotseconomy.org/errors/';

/** Media type of every error body (RFC 9457). */
export const PROBLEM_CONTENT_TYPE = 'application/problem+json';

/** One field-level failure; `pointer` is a JSON Pointer into the validated input. */
export type ProblemFieldError = { pointer: string; code: string; detail: string };

/**
 * What a route answers. `error` is the value the route sent before the API
 * standard and is kept verbatim (callers match on it, so it is not upper-cased);
 * `code` is the upper-case machine code, derived from `error` when not given.
 * `extra` carries any other field the route already sent (add-only).
 */
export interface ProblemInput {
  error: unknown;
  code?: string;
  message?: string;
  detail?: string;
  errors?: ProblemFieldError[];
  extra?: Record<string, unknown>;
}

/** RFC 6901 JSON Pointer for a path. */
export function toPointer(path: ReadonlyArray<PropertyKey>): string {
  return path.map((p) => `/${String(p).replace(/~/g, '~0').replace(/\//g, '~1')}`).join('');
}

/** `Insufficient scope` -> `INSUFFICIENT_SCOPE`, `duplicate-fallback` -> `DUPLICATE_FALLBACK`. */
export function codeFrom(text: string): string {
  const code = text.toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_+|_+$/g, '');
  return code || 'ERROR';
}

export function problemBody(status: number, requestId: string, input: ProblemInput): Record<string, unknown> {
  const title = STATUS_CODES[status] ?? 'Error';
  const code = input.code ?? codeFrom(typeof input.error === 'string' ? input.error : title);
  const message = input.message ?? (typeof input.error === 'string' ? input.error : title);
  return {
    // Existing fields first, so a standard field always wins a name clash.
    ...input.extra,
    type: PROBLEM_TYPE_BASE + code.toLowerCase().replace(/_/g, '-'),
    title,
    status,
    detail: input.detail ?? message,
    code,
    request_id: requestId,
    error: input.error,
    message,
    ...(input.errors ? { errors: input.errors } : {}),
  };
}

/** Sends an RFC 9457 problem; every error reply in the service goes through here. */
export function sendProblem(reply: FastifyReply, status: number, input: ProblemInput): FastifyReply {
  return reply.code(status).type(PROBLEM_CONTENT_TYPE).send(problemBody(status, String(reply.request.id), input));
}

export function zodFieldErrors(err: z.ZodError): ProblemFieldError[] {
  return err.issues.map((i) => ({ pointer: toPointer(i.path), code: i.code, detail: i.message }));
}

/**
 * 400 for a request that failed a Zod schema. Routes answered the bare
 * `z.formatError` tree before the standard; it stays at the top level beside
 * the problem fields (add-only), and `errors[]` lists each failure by pointer.
 */
export function sendValidationProblem(reply: FastifyReply, err: z.ZodError): FastifyReply {
  return sendProblem(reply, 400, {
    error: 'VALIDATION_ERROR',
    message: 'Request validation failed',
    errors: zodFieldErrors(err),
    extra: z.formatError(err) as Record<string, unknown>,
  });
}
