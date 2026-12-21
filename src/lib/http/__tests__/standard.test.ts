import Fastify from 'fastify';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { codeFrom, problemBody, sendProblem, sendValidationProblem, toPointer } from '../problem';
import { registerApiStandard, requestIdFrom, serverOptions, traceIdFrom } from '../standard';
import { registerRawJsonBody } from '../../../plugins/raw-body';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const TRACE = '0af7651916cd43dd8448eb211c80319c';
const TRACEPARENT = `00-${TRACE}-b7ad6b7169203331-01`;

function build(lines?: string[]) {
  const app = Fastify(serverOptions(lines ? { level: 'info', stream: { write: (l: string) => void lines.push(l) } } : false));
  registerRawJsonBody(app);
  registerApiStandard(app);
  app.get('/ok', async (req) => {
    req.log.info('handled');
    return { ok: true };
  });
  app.get('/boom', async () => {
    // The kind of message a driver or provider throws: host, SQL, a recipient.
    throw new Error('connect ECONNREFUSED 10.0.0.5:5432 select * from deliveries where to=+919999999999');
  });
  app.post('/echo', async (req) => ({ raw: (req as unknown as { rawBody?: Buffer }).rawBody?.toString('utf8') }));
  app.get('/conflict', async (_req, reply) => sendProblem(reply, 409, { error: 'duplicate-fallback', extra: { enqueued: false } }));
  app.post('/validate', async (req, reply) => {
    const r = z.object({ to: z.object({ phone: z.string() }) }).safeParse(req.body);
    return r.success ? { ok: true } : sendValidationProblem(reply, r.error);
  });
  return app;
}

describe('problemBody', () => {
  it('keeps the existing fields and adds the standard ones; error keeps its text', () => {
    const b = problemBody(403, 'rid', { error: 'Insufficient scope', extra: { required: 'templates:admin' } });
    expect(b).toEqual({
      required: 'templates:admin',
      type: 'https://docs.bluedotseconomy.org/errors/insufficient-scope',
      title: 'Forbidden',
      status: 403,
      detail: 'Insufficient scope',
      code: 'INSUFFICIENT_SCOPE',
      request_id: 'rid',
      error: 'Insufficient scope',
      message: 'Insufficient scope',
    });
  });

  it('a standard field wins a clash with an existing one', () => {
    expect(problemBody(400, 'rid', { error: 'x', extra: { status: 'nope', request_id: 'forged' } })).toMatchObject({ status: 400, request_id: 'rid' });
  });

  it('derives an upper-case code from the error text', () => {
    expect(codeFrom('duplicate-fallback')).toBe('DUPLICATE_FALLBACK');
    expect(codeFrom('audit store unavailable')).toBe('AUDIT_STORE_UNAVAILABLE');
    expect(codeFrom('---')).toBe('ERROR');
  });

  it('builds RFC 6901 pointers', () => {
    expect(toPointer(['to', 'phone'])).toBe('/to/phone');
    expect(toPointer(['a/b', 'c~d', 0])).toBe('/a~1b/c~0d/0');
  });
});

describe('request id (X-Request-Id)', () => {
  it('echoes a safe caller value on success and error responses', async () => {
    const app = build();
    for (const url of ['/ok', '/boom', '/nope', '/conflict']) {
      const res = await app.inject({ method: 'GET', url, headers: { 'x-request-id': 'abc-123.def:4_5' } });
      expect(res.headers['x-request-id']).toBe('abc-123.def:4_5');
      if (res.statusCode >= 400) expect(res.json().request_id).toBe('abc-123.def:4_5');
    }
  });

  it.each([
    ['oversized', 'a'.repeat(129)],
    ['spaces', 'abc def'],
    ['markup', '<script>alert(1)</script>'],
    ['log injection', 'abc\\ninjected'],
    ['empty', ''],
  ])('replaces a %s value with a fresh UUID, never echoing it', async (_name, value) => {
    const res = await build().inject({ method: 'GET', url: '/nope', headers: { 'x-request-id': value } });
    expect(res.headers['x-request-id']).toMatch(UUID);
    expect(res.headers['x-request-id']).not.toBe(value);
    expect(res.json().request_id).toBe(res.headers['x-request-id']);
  });

  it('accepts exactly 128 characters; a repeated header (array) is replaced', () => {
    expect(requestIdFrom('a'.repeat(128))).toBe('a'.repeat(128));
    expect(requestIdFrom(['a', 'b'])).toMatch(UUID);
    expect(requestIdFrom(undefined)).toMatch(UUID);
  });

  it('logs it as reqId, with the trace id of a valid traceparent', async () => {
    const lines: string[] = [];
    await build(lines).inject({ method: 'GET', url: '/ok', headers: { 'x-request-id': 'rid-1', traceparent: TRACEPARENT } });
    const handled = lines.map((l) => JSON.parse(l)).find((l) => l.msg === 'handled');
    expect(handled).toMatchObject({ reqId: 'rid-1', trace_id: TRACE });
  });
});

describe('traceparent', () => {
  it('takes only the trace id of a well-formed W3C value', () => {
    expect(traceIdFrom(TRACEPARENT)).toBe(TRACE);
    expect(traceIdFrom(`00-${'0'.repeat(32)}-b7ad6b7169203331-01`)).toBeUndefined();
    expect(traceIdFrom(`00-${TRACE}-${'0'.repeat(16)}-01`)).toBeUndefined();
    expect(traceIdFrom(`ff-${TRACE}-b7ad6b7169203331-01`)).toBeUndefined();
    expect(traceIdFrom(`00-${TRACE.toUpperCase()}-b7ad6b7169203331-01`)).toBeUndefined();
    expect(traceIdFrom('garbage')).toBeUndefined();
    expect(traceIdFrom(undefined)).toBeUndefined();
  });

  it('a malformed traceparent adds no trace_id to the logs', async () => {
    const lines: string[] = [];
    await build(lines).inject({ method: 'GET', url: '/ok', headers: { traceparent: 'garbage' } });
    const handled = lines.map((l) => JSON.parse(l)).find((l) => l.msg === 'handled');
    expect(handled.trace_id).toBeUndefined();
  });
});

describe('error and not-found handlers', () => {
  it('a thrown error is 500 problem+json with no internal message, stack or recipient', async () => {
    const lines: string[] = [];
    const res = await build(lines).inject({ method: 'GET', url: '/boom' });
    expect(res.statusCode).toBe(500);
    expect(res.headers['content-type']).toMatch(/^application\/problem\+json/);
    const body = res.json();
    expect(body).toMatchObject({ status: 500, title: 'Internal Server Error', code: 'INTERNAL_ERROR', error: 'Internal Server Error', message: 'Internal Server Error' });
    for (const leak of ['ECONNREFUSED', '10.0.0.5', '+919999999999', 'select', 'stack', 'at ']) expect(res.body).not.toContain(leak);
    // The log line names the request and the error type only: the message can carry
    // a recipient, a variable value or SQL parameters, so it is never logged.
    const line = lines.find((l) => l.includes('request failed'));
    expect(line).toBeDefined();
    expect(JSON.parse(line!)).toMatchObject({ reqId: body.request_id, method: 'GET', route: '/boom', err: { name: 'Error' } });
    for (const leak of ['ECONNREFUSED', '10.0.0.5', '+919999999999', 'select', '"stack"', 'standard.test']) expect(lines.join('')).not.toContain(leak);
  });

  it('a database error logs only the describeDbError summary, never the query or its params', async () => {
    const lines: string[] = [];
    const app = build(lines);
    app.get('/db', async () => {
      const err = Object.assign(new Error('Failed query: insert into deliveries values ($1) params: +918888888888'), {
        name: 'DrizzleQueryError',
        query: 'insert into deliveries values ($1)',
        params: ['+918888888888'],
        cause: Object.assign(new Error('terminating connection due to administrator command'), { code: '57P01' }),
      });
      throw err;
    });
    const res = await app.inject({ method: 'GET', url: '/db' });
    expect(res.statusCode).toBe(500);
    const line = lines.find((l) => l.includes('request failed'));
    expect(JSON.parse(line!)).toMatchObject({ route: '/db', err: { name: 'DrizzleQueryError', db: '[57P01] terminating connection due to administrator command' } });
    for (const leak of ['+918888888888', 'insert into', '"stack"']) expect(lines.join('')).not.toContain(leak);
  });

  it('an unknown route is 404 problem+json carrying error and message', async () => {
    const res = await build().inject({ method: 'GET', url: '/nope?x=1' });
    expect(res.statusCode).toBe(404);
    expect(res.headers['content-type']).toMatch(/^application\/problem\+json/);
    expect(res.json()).toMatchObject({ error: 'Not Found', message: 'Route GET:/nope not found', code: 'NOT_FOUND', statusCode: 404 });
  });

  it('framework 4xx errors (415, bad JSON) keep error, message and code', async () => {
    const app = build();
    const media = await app.inject({ method: 'POST', url: '/echo', payload: 'a=1', headers: { 'content-type': 'application/x-www-form-urlencoded' } });
    expect(media.statusCode).toBe(415);
    expect(media.headers['content-type']).toMatch(/^application\/problem\+json/);
    expect(media.json()).toMatchObject({ status: 415, error: 'Unsupported Media Type', code: 'FST_ERR_CTP_INVALID_MEDIA_TYPE', statusCode: 415 });
    expect(typeof media.json().message).toBe('string');
    const bad = await app.inject({ method: 'POST', url: '/echo', payload: '{bad', headers: { 'content-type': 'application/json' } });
    expect(bad.statusCode).toBe(400);
    expect(bad.json()).toMatchObject({ status: 400, error: 'Bad Request', statusCode: 400 });
    expect(typeof bad.json().message).toBe('string');
  });

  it('route problems keep their extra fields', async () => {
    const res = await build().inject({ method: 'GET', url: '/conflict' });
    expect(res.json()).toMatchObject({ status: 409, error: 'duplicate-fallback', message: 'duplicate-fallback', code: 'DUPLICATE_FALLBACK', enqueued: false });
  });

  it('validation problems carry JSON Pointer errors beside the old Zod tree', async () => {
    const res = await build().inject({ method: 'POST', url: '/validate', payload: { to: {} } });
    expect(res.statusCode).toBe(400);
    const body = res.json();
    expect(body).toMatchObject({ error: 'VALIDATION_ERROR', code: 'VALIDATION_ERROR', message: 'Request validation failed' });
    expect(body.errors).toEqual([{ pointer: '/to/phone', code: 'invalid_type', detail: expect.any(String) }]);
    expect(body.to.phone._errors).toHaveLength(1);
  });
});

describe('raw body (HMAC signing input)', () => {
  it('is untouched by the request-id and trace hooks', async () => {
    const payload = '{ "a" : 1,\n "b":[2] }';
    const res = await build().inject({
      method: 'POST',
      url: '/echo',
      payload,
      headers: { 'content-type': 'application/json', 'x-request-id': 'rid', traceparent: TRACEPARENT },
    });
    expect(res.json()).toEqual({ raw: payload });
  });
});

describe('log redaction', () => {
  it('redacts credentials and recipients if a log line ever carries them', () => {
    const lines: string[] = [];
    const app = Fastify(serverOptions({ level: 'info', stream: { write: (l: string) => void lines.push(l) } }));
    app.log.info({
      req: { headers: { authorization: 'Bearer secret-token', 'x-ns-signature': 'v2=sig', 'x-ns-key': 'keyid', 'x-ns-nonce': 'n1' } },
      job: { to: '+919999999999', recipients: ['a@b.co'] },
      to: { email: 'a@b.co' },
    }, 'x');
    const out = lines.join('');
    for (const leak of ['secret-token', 'v2=sig', 'keyid', 'n1', '+919999999999', 'a@b.co']) expect(out).not.toContain(leak);
  });
});
