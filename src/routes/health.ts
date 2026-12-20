import type { FastifyInstance } from 'fastify';
import { getPool } from '../lib/db/client';
import redis from '../lib/redis';

export type CheckStatus = 'ok' | 'down';

export interface HealthDeps {
  pingPostgres: () => Promise<unknown>;
  pingRedis: () => Promise<unknown>;
  /** Cap on each check, so a hung connection answers 503 instead of hanging. */
  timeoutMs?: number;
}

const defaultDeps: HealthDeps = {
  pingPostgres: () => getPool().query('select 1'),
  pingRedis: () => redis.ping(),
};

/** Runs one dependency check with a hard timeout. Never throws. */
export async function probe(fn: () => Promise<unknown>, ms: number): Promise<CheckStatus> {
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      fn(),
      new Promise((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error('timeout')), ms);
      }),
    ]);
    return 'ok';
  } catch {
    return 'down';
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * GET /health/live and GET /health/ready (docs/standards/api-standard.md).
 * Unauthenticated and content-free: the body is `{status, checks}` and nothing
 * else (no error text, host or timing). The worker is not checked: the API
 * process forks it and exits if it dies.
 */
export function healthRoutes(deps: HealthDeps = defaultDeps) {
  const ms = deps.timeoutMs ?? 2000;
  return async function routes(app: FastifyInstance) {
    app.get('/health/live', async () => ({ status: 'ok', checks: {} }));

    app.get('/health/ready', async (_req, reply) => {
      const [postgres, redisStatus] = await Promise.all([probe(deps.pingPostgres, ms), probe(deps.pingRedis, ms)]);
      const up = postgres === 'ok' && redisStatus === 'ok';
      return reply.code(up ? 200 : 503).send({ status: up ? 'ok' : 'down', checks: { postgres, redis: redisStatus } });
    });
  };
}
