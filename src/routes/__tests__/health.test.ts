import Fastify from 'fastify';
import { describe, expect, it, vi } from 'vitest';

vi.mock('../../lib/redis', async () => {
  const { RedisFake } = await import('../../lib/__tests__/redis-fake');
  return { default: new RedisFake() };
});

const { healthRoutes } = await import('../health');

const never = () => new Promise(() => {});
const fail = async () => {
  throw new Error('connect ECONNREFUSED 10.0.0.5:5432 password=hunter2');
};
const ok = async () => 'PONG';

async function app(deps: Parameters<typeof healthRoutes>[0]) {
  const a = Fastify({ logger: false });
  await a.register(healthRoutes(deps));
  return a;
}

describe('GET /health/live', () => {
  it('answers ok with no I/O', async () => {
    const pg = vi.fn(ok);
    const res = await (await app({ pingPostgres: pg, pingRedis: pg })).inject({ method: 'GET', url: '/health/live' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ status: 'ok', checks: {} });
    expect(pg).not.toHaveBeenCalled();
  });
});

describe('GET /health/ready', () => {
  it('is 200 when Postgres and Redis answer', async () => {
    const res = await (await app({ pingPostgres: ok, pingRedis: ok })).inject({ method: 'GET', url: '/health/ready' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ status: 'ok', checks: { postgres: 'ok', redis: 'ok' } });
  });

  it.each([
    ['postgres', { pingPostgres: never, pingRedis: ok }, { postgres: 'down', redis: 'ok' }],
    ['redis', { pingPostgres: ok, pingRedis: never }, { postgres: 'ok', redis: 'down' }],
  ])('is 503 within the cap (not a hang) when %s hangs', async (_name, deps, checks) => {
    const started = Date.now();
    const res = await (await app({ ...deps, timeoutMs: 50 })).inject({ method: 'GET', url: '/health/ready' });
    expect(Date.now() - started).toBeLessThan(1000);
    expect(res.statusCode).toBe(503);
    expect(res.json()).toEqual({ status: 'down', checks });
  });

  it('defaults the cap to 2 s', async () => {
    vi.useFakeTimers();
    try {
      const a = await app({ pingPostgres: never, pingRedis: ok });
      const pending = a.inject({ method: 'GET', url: '/health/ready' });
      await vi.advanceTimersByTimeAsync(1999);
      let settled = false;
      void pending.then(() => (settled = true));
      await vi.advanceTimersByTimeAsync(0);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect((await pending).statusCode).toBe(503);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a failing check exposes nothing but its status', async () => {
    const res = await (await app({ pingPostgres: fail, pingRedis: fail })).inject({ method: 'GET', url: '/health/ready' });
    expect(res.statusCode).toBe(503);
    expect(res.json()).toEqual({ status: 'down', checks: { postgres: 'down', redis: 'down' } });
    expect(res.body).not.toContain('ECONNREFUSED');
  });
});
