import Fastify from 'fastify';
import { describe, expect, it, vi } from 'vitest';

// Every route's error answer is problem+json and still carries error and message.
vi.mock('../../plugins/auth', () => ({ authenticate: vi.fn(() => async () => {}) }));
vi.mock('../../lib/metrics', () => ({ renderPrometheus: vi.fn() }));
vi.mock('../../lib/providers', () => ({ providers: {} }));
const queue = vi.hoisted(() => ({
  retryFailedJobs: vi.fn(async () => ({ retried: [], skipped: [], refused: [], not_found: ['j1'] })),
  getQueueMetrics: vi.fn(async () => {
    throw new Error('redis 10.0.0.5 refused');
  }),
}));
vi.mock('../../lib/queue', () => queue);

const { registerApiStandard } = await import('../../lib/http/standard');
const { retryRoutes } = await import('../retry');
const { providerRoutes } = await import('../providers');
const { metricsRoutes } = await import('../metrics');

async function build() {
  const app = Fastify({ logger: false });
  registerApiStandard(app);
  await app.register(retryRoutes);
  await app.register(providerRoutes);
  await app.register(metricsRoutes);
  return app;
}

const PROBLEM = /^application\/problem\+json/;

describe('route error bodies', () => {
  it('POST /failed/retry 404 keeps the retry counts and adds error, message and code', async () => {
    const res = await (await build()).inject({ method: 'POST', url: '/failed/retry', payload: { job_id: 'j1' } });
    expect(res.statusCode).toBe(404);
    expect(res.headers['content-type']).toMatch(PROBLEM);
    expect(res.json()).toMatchObject({ status: 404, error: 'job_not_found', code: 'JOB_NOT_FOUND', retried: [], skipped: 0, refused: [], not_found: ['j1'] });
    expect(typeof res.json().message).toBe('string');
  });

  it('POST /failed/retry 400 is a validation problem', async () => {
    const res = await (await build()).inject({ method: 'POST', url: '/failed/retry', payload: { limit: 0 } });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ error: 'VALIDATION_ERROR', message: 'Request validation failed', errors: [{ pointer: '/limit' }] });
  });

  it('GET /providers/:name 404 keeps its error text', async () => {
    const res = await (await build()).inject({ method: 'GET', url: '/providers/nope' });
    expect(res.statusCode).toBe(404);
    expect(res.headers['content-type']).toMatch(PROBLEM);
    expect(res.json()).toMatchObject({ error: 'Provider not found', message: 'Provider not found', code: 'PROVIDER_NOT_FOUND' });
  });

  it('GET /metrics/queue 500 does not leak the internal error', async () => {
    const res = await (await build()).inject({ method: 'GET', url: '/metrics/queue' });
    expect(res.statusCode).toBe(500);
    expect(res.json()).toMatchObject({ error: 'Failed to fetch metrics', message: 'Failed to fetch metrics' });
    expect(res.body).not.toContain('10.0.0.5');
  });
});
