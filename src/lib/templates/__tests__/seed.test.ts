import { beforeEach, describe, expect, it, vi } from 'vitest';
import { TemplateError } from '../errors';

const client = vi.hoisted(() => ({ query: vi.fn(), release: vi.fn() }));
const repo = vi.hoisted(() => ({
  listTemplates: vi.fn(),
  createTemplateDraft: vi.fn(),
  publishTemplate: vi.fn(),
  reapplySeedDraft: vi.fn(),
}));
vi.mock('../../db/client', () => ({ getPool: () => ({ connect: async () => client }) }));
vi.mock('../../network', () => ({ currentNetwork: () => 'n', NetworkNotConfigured: class extends Error {} }));
const sms = vi.hoisted(() => ({ vendor: 'msg91', renders: 'provider', templates: {}, configuredTemplates: [] as unknown[] }));
vi.mock('../../providers', () => ({ providers: { sms } }));
vi.mock('../repo', async (importOriginal) => ({ ...(await importOriginal<typeof import('../repo')>()), ...repo }));

const { seedBuiltinTemplates } = await import('../seed');

const textOf = (q: string | { text: string }) => (typeof q === 'string' ? q : q.text);

const t0 = new Date('2026-10-01T00:00:00Z');
const seedDraft = (over: Record<string, unknown> = {}) => ({
  id: 'd1', provider: 'msg91', status: 'draft', createdBy: 'system:seed', version: 1, createdAt: t0, updatedAt: t0, ...over,
});

beforeEach(() => {
  vi.clearAllMocks();
  client.query.mockResolvedValue({ rows: [] });
  repo.listTemplates.mockResolvedValue([{ provider: 'msg91' }]);
  process.env.SMS_LOGIN_OTP_TEMPLATE_ID = 'flow-otp';
  sms.configuredTemplates = [];
});

describe('seedBuiltinTemplates lock handling', () => {
  it('releases the connection with the error when the advisory unlock fails, so the pool destroys it', async () => {
    const unlockErr = new Error('connection lost');
    client.query.mockImplementation(async (q: string | { text: string }) => {
      if (textOf(q).includes('pg_advisory_unlock')) throw unlockErr;
      return { rows: [] };
    });
    await expect(seedBuiltinTemplates()).rejects.toBe(unlockErr);
    expect(client.release).toHaveBeenCalledWith(unlockErr);
  });

  it('releases the connection normally when the unlock succeeds', async () => {
    expect(await seedBuiltinTemplates()).toBe('exists');
    expect(client.release).toHaveBeenCalledWith(undefined);
  });

  it('raises only the lock wait: 120s server bound, a positive per-query client bound, then RESET before seeding', async () => {
    client.release.mockClear();
    client.query.mockReset();
    client.query.mockResolvedValue({ rows: [] });
    expect(await seedBuiltinTemplates()).toBe('exists');
    const calls = client.query.mock.calls.map((c) => c[0]);
    expect(calls[0]).toBe(`SET statement_timeout = '120s'`);
    expect(calls[1]).toEqual({ text: 'SELECT pg_advisory_lock(hashtext($1))', values: ['notification-service:seed'], query_timeout: 125_000 });
    expect(calls[2]).toBe('RESET statement_timeout');
    expect(textOf(calls[3])).toContain('pg_advisory_unlock');
    expect(client.release).toHaveBeenCalledWith(undefined);
  });

  it('destroys the connection when RESET fails, so the raised timeout never returns to the pool', async () => {
    client.release.mockClear();
    const resetErr = new Error('reset failed');
    client.query.mockImplementation(async (q: string | { text: string }) => {
      if (textOf(q).startsWith('RESET')) throw resetErr;
      return { rows: [] };
    });
    await expect(seedBuiltinTemplates()).rejects.toBe(resetErr);
    expect(client.release).toHaveBeenCalledWith(resetErr);
  });

  it('destroys the connection when the lock wait fails, since the server may still grant the lock', async () => {
    client.release.mockClear();
    const timeoutErr = new Error('Query read timeout');
    client.query.mockImplementation(async (q: string | { text: string }) => {
      if (textOf(q).includes('pg_advisory_lock(')) throw timeoutErr;
      return { rows: [] };
    });
    await expect(seedBuiltinTemplates()).rejects.toBe(timeoutErr);
    expect(client.release).toHaveBeenCalledWith(timeoutErr);
  });
});

describe('seedBuiltinTemplates retry of its own draft', () => {
  it('re-applies env values to an untouched seed draft and retries publish', async () => {
    repo.listTemplates.mockResolvedValue([seedDraft()]);
    repo.reapplySeedDraft.mockResolvedValue(seedDraft());
    repo.publishTemplate.mockResolvedValue({});
    expect(await seedBuiltinTemplates()).toBe('seeded_active');
    expect(repo.reapplySeedDraft).toHaveBeenCalledWith('d1', expect.objectContaining({ providerTemplateId: 'flow-otp' }));
    expect(repo.publishTemplate).toHaveBeenCalledWith('d1', 'system:seed');
    expect(repo.createTemplateDraft).not.toHaveBeenCalled();
  });

  it('treats an admin-edited seed draft as exists', async () => {
    repo.listTemplates.mockResolvedValue([seedDraft({ updatedAt: new Date(t0.getTime() + 1000) })]);
    expect(await seedBuiltinTemplates()).toBe('exists');
    expect(repo.reapplySeedDraft).not.toHaveBeenCalled();
    expect(repo.publishTemplate).not.toHaveBeenCalled();
  });

  it('treats a seed draft beside an admin row as exists', async () => {
    repo.listTemplates.mockResolvedValue([seedDraft(), seedDraft({ id: 'd2', createdBy: 'admin', version: 2 })]);
    expect(await seedBuiltinTemplates()).toBe('exists');
    expect(repo.publishTemplate).not.toHaveBeenCalled();
  });

  it('treats an active seed row as exists', async () => {
    repo.listTemplates.mockResolvedValue([seedDraft({ status: 'active' })]);
    expect(await seedBuiltinTemplates()).toBe('exists');
    expect(repo.publishTemplate).not.toHaveBeenCalled();
  });

  it('answers exists when an admin touched the draft between list and re-apply', async () => {
    repo.listTemplates.mockResolvedValue([seedDraft()]);
    repo.reapplySeedDraft.mockRejectedValue(new TemplateError('invalid_state', 'touched'));
    expect(await seedBuiltinTemplates()).toBe('exists');
    expect(repo.publishTemplate).not.toHaveBeenCalled();
  });

  it('warns when the seed is left as a draft', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    repo.listTemplates.mockResolvedValue([seedDraft()]);
    repo.reapplySeedDraft.mockResolvedValue(seedDraft());
    repo.publishTemplate.mockRejectedValue(new TemplateError('incomplete_template', 'no body'));
    expect(await seedBuiltinTemplates()).toBe('seeded_draft');
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('incomplete_template'));
    warn.mockRestore();
  });
});

describe('seedBuiltinTemplates configured template rows', () => {
  const row = (key: string, over: Record<string, unknown> = {}) => ({
    template_key: key, network: 'n', channel: 'sms', locale: 'en', provider: 'msg91', provider_template_id: `id-${key}`,
    variables: [
      { name: 'num', from: 'message', sensitive: true },
      { name: 'urg', type: 'url', value: 'https://app.example.org' },
    ],
    ...over,
  });

  beforeEach(() => {
    repo.listTemplates.mockResolvedValue([]);
    repo.createTemplateDraft.mockImplementation(async (input: { templateKey: string }) => ({ id: input.templateKey }));
    repo.publishTemplate.mockResolvedValue({});
  });

  it('seeds login_otp from its configured row, keeping from and value', async () => {
    sms.configuredTemplates = [row('login_otp')];
    expect(await seedBuiltinTemplates()).toBe('seeded_active');
    expect(repo.createTemplateDraft).toHaveBeenCalledWith(
      expect.objectContaining({
        templateKey: 'login_otp',
        providerTemplateId: 'id-login_otp',
        variables: [
          { name: 'num', required: true, type: 'string', sensitive: true, raw: false, from: 'message' },
          { name: 'urg', required: true, type: 'url', sensitive: false, raw: false, value: 'https://app.example.org' },
        ],
      }),
      'system:seed',
    );
  });

  it('seeds every other row of this network and skips other networks', async () => {
    sms.configuredTemplates = [row('signals_signin_otp'), row('aggregator_signin_otp', { network: 'other' })];
    await seedBuiltinTemplates();
    const keys = repo.createTemplateDraft.mock.calls.map(([input]) => (input as { templateKey: string }).templateKey);
    expect(keys).toEqual(['login_otp', 'signals_signin_otp']);
  });

  it('defaults sensitive to true on OTP-keyed rows and false elsewhere', async () => {
    const plain = { variables: [{ name: 'num', from: 'message' }] };
    sms.configuredTemplates = [row('signals_signin_otp', plain), row('welcome_sms', plain)];
    await seedBuiltinTemplates();
    const sensitiveOf = (key: string) => {
      const call = repo.createTemplateDraft.mock.calls.find(([input]) => (input as { templateKey: string }).templateKey === key);
      return (call?.[0] as { variables: { sensitive: boolean }[] }).variables[0].sensitive;
    };
    expect(sensitiveOf('signals_signin_otp')).toBe(true);
    expect(sensitiveOf('welcome_sms')).toBe(false);
  });

  it('keeps an explicit sensitive: false on an OTP-keyed row', async () => {
    sms.configuredTemplates = [row('signals_signin_otp', { variables: [{ name: 'num', from: 'message', sensitive: false }] })];
    await seedBuiltinTemplates();
    const call = repo.createTemplateDraft.mock.calls.find(([input]) => (input as { templateKey: string }).templateKey === 'signals_signin_otp');
    expect((call?.[0] as { variables: { sensitive: boolean }[] }).variables[0].sensitive).toBe(false);
  });

  it('leaves a configured row alone once the vendor has one', async () => {
    sms.configuredTemplates = [row('signals_signin_otp')];
    repo.listTemplates.mockImplementation(async ({ templateKey }: { templateKey: string }) =>
      templateKey === 'signals_signin_otp' ? [{ provider: 'msg91', status: 'active' }] : [],
    );
    await seedBuiltinTemplates();
    const keys = repo.createTemplateDraft.mock.calls.map(([input]) => (input as { templateKey: string }).templateKey);
    expect(keys).toEqual(['login_otp']);
  });
});
