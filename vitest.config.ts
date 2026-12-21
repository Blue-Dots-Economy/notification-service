import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // Node, not jsdom: this is a Fastify service with no DOM anywhere.
    environment: 'node',
    // Unit tests run without a Redis password; the real client module is only
    // constructed under this opt-out.
    env: { REDIS_ALLOW_NO_AUTH: 'true', NS_RECIPIENT_HASH_KEY: 'test-recipient-hash-key-0123456789abcdef' },
    include: ['src/**/*.test.ts'],
    // Redis is faked (src/lib/__tests__/redis-fake.ts), so nothing here needs a
    // server or Docker. Real-Redis coverage goes in `*.integration.test.ts`.
    exclude: ['**/node_modules/**', '**/dist/**', '**/*.integration.test.ts'],
  },
});
