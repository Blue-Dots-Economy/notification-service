import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// `../../../metrics` opens a Redis connection on import, which would keep the test
// process alive. These tests are about the MSG91 request, not about counters.
vi.mock('../../../metrics', () => ({
  incr: vi.fn(async () => {}),
  setGauge: vi.fn(async () => {}),
  renderPrometheus: vi.fn(async () => ''),
}));

import { loadOtpTemplateConfigs, sendSmsWithMsg91, smsProvider } from '../msg91';
import { parseTemplateConfig } from '../template_config';
import { renderTemplate } from '../../../templates/render';
import type { TemplateRow } from '../../../db/schema';

function mockFetchOk() {
  const fetchMock = vi
    .fn()
    .mockResolvedValue({ ok: true, status: 200, json: async () => ({}), text: async () => '' });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

function bodyOf(fetchMock: ReturnType<typeof vi.fn>) {
  return JSON.parse((fetchMock.mock.calls[0]![1] as { body: string }).body);
}

describe('msg91 SMS provider', () => {
  beforeEach(() => {
    process.env.MSG91_AUTH_KEY = 'k';
  });
  afterEach(() => vi.unstubAllGlobals());

  it('sends variables under their declared names; the OTP flow slot is a variable named var', async () => {
    const fetchMock = mockFetchOk();
    const res = await sendSmsWithMsg91('+919000000001', 'flow-otp', { var: '123456' });
    expect(res.ok).toBe(true);
    const body = bodyOf(fetchMock);
    expect(body.template_id).toBe('flow-otp');
    expect(body.recipients).toEqual([{ mobiles: '919000000001', var: '123456' }]);
  });

  it('spreads multi-var named variables onto the recipient', async () => {
    const fetchMock = mockFetchOk();
    await sendSmsWithMsg91('919000000002', 'flow-profile-create', {
      name: 'Asha',
      link: 'https://x',
    });
    expect(bodyOf(fetchMock).recipients).toEqual([
      { mobiles: '919000000002', name: 'Asha', link: 'https://x' },
    ]);
  });

  it('strips a leading + from the mobile number', async () => {
    const fetchMock = mockFetchOk();
    await sendSmsWithMsg91('+919000000003', 'flow', { name: 'X' });
    expect(bodyOf(fetchMock).recipients[0].mobiles).toBe('919000000003');
  });

  it('a `mobiles` variable cannot override the resolved recipient phone', async () => {
    const fetchMock = mockFetchOk();
    await sendSmsWithMsg91('+919000000004', 'flow', {
      name: 'X',
      mobiles: '910000000000', // hijack attempt
    });
    expect(bodyOf(fetchMock).recipients[0].mobiles).toBe('919000000004');
  });

  it('returns ok:false on a non-2xx MSG91 response', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({ ok: false, status: 400, text: async () => 'bad flow id' })
    );
    expect((await sendSmsWithMsg91('9100', 'flow', { name: 'X' })).ok).toBe(false);
  });

  it('logs the MSG91 error body, which used to print as a pending Promise', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({ ok: false, status: 400, text: async () => 'bad flow id' })
    );

    await sendSmsWithMsg91('9100', 'flow', { name: 'X' });

    expect(log).toHaveBeenCalledWith(expect.stringContaining('bad flow id'));
    log.mockRestore();
  });

  it('does not retry a 4xx (our request) but does retry a 5xx (theirs)', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({ ok: false, status: 401, text: async () => '' })
    );
    expect((await sendSmsWithMsg91('9100', 'flow', { name: 'X' })).retryable).toBe(false);

    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({ ok: false, status: 502, text: async () => '' })
    );
    expect((await sendSmsWithMsg91('9100', 'flow', { name: 'X' })).retryable).toBe(true);
  });

  it('retries a network failure rather than dropping the message', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('ECONNRESET')));
    const res = await sendSmsWithMsg91('9100', 'flow', { name: 'X' });
    expect(res.ok).toBe(false);
    expect(res.retryable).toBe(true);
  });

  // Keycloak and guardian OTP send one `message` variable; the DLT flow has a
  // single ##var## slot. sendRendered must keep that mapping.
  it('sendRendered sends a lone message as declared and spreads named variables', async () => {
    const fetchMock = mockFetchOk();
    const rendered = (variables: Record<string, string>) =>
      ({ mode: 'provider', channel: 'sms', providerTemplateId: 'flow-otp', variables }) as const;
    expect((await smsProvider.sendRendered({ to: '+919000000005', providerTemplateId: 'flow-otp', rendered: rendered({ message: '123456' }) })).ok).toBe(true);
    await smsProvider.sendRendered({ to: '+919000000005', providerTemplateId: 'flow-2', rendered: rendered({ name: 'Asha', link: 'https://x' }) });
    expect(bodyOf(fetchMock)).toMatchObject({ template_id: 'flow-otp', recipients: [{ mobiles: '919000000005', message: '123456' }] });
    const second = JSON.parse((fetchMock.mock.calls[1]![1] as { body: string }).body);
    expect(second).toMatchObject({ template_id: 'flow-2', recipients: [{ mobiles: '919000000005', name: 'Asha', link: 'https://x' }] });
  });

  it('sendRendered refuses content without a provider template id', async () => {
    const fetchMock = mockFetchOk();
    const res = await smsProvider.sendRendered({
      to: '+919000000005', providerTemplateId: null,
      rendered: { mode: 'provider', channel: 'sms', providerTemplateId: 'x', variables: {} } as never,
    });
    expect(res).toMatchObject({ ok: false, retryable: false });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('declares its vendor and render mode', () => {
    expect(smsProvider.vendor).toBe('msg91');
    expect(smsProvider.renders).toBe('provider');
  });
});

// One row in the notification-service template table shape, as up-gzb configures it.
function otpRow(key: string, overrides: Record<string, unknown> = {}) {
  return JSON.stringify({
    template_key: key,
    network: 'blue_dot',
    channel: 'sms',
    locale: 'en',
    provider: 'msg91',
    provider_template_id: `flow-${key}`,
    body_text: '{{num}} is the OTP on Rojgar Mitra {{urg}}.',
    variables: [
      { name: 'num', from: 'message', sensitive: true },
      { name: 'urg', type: 'url', value: 'https://example.in' },
    ],
    ...overrides,
  });
}

describe('msg91 OTP template configs', () => {
  it('loads nothing when no row is set', () => {
    expect(loadOtpTemplateConfigs({})).toEqual({});
  });

  it('loads signals and aggregator rows by template key', () => {
    const rows = loadOtpTemplateConfigs({
      MSG91_TEMPLATE_SIGNALS_SIGNIN_OTP: otpRow('signals_signin_otp'),
      MSG91_TEMPLATE_AGGREGATOR_SIGNUP_OTP: otpRow('aggregator_signup_otp'),
    });
    expect(Object.keys(rows)).toEqual(['signals_signin_otp', 'aggregator_signup_otp']);
    expect(rows.aggregator_signup_otp.provider_template_id).toBe('flow-aggregator_signup_otp');
  });

  it.each([
    ['not JSON', '{'],
    ['the wrong template_key', otpRow('signals_signup_otp')],
    ['provider pinnacle', otpRow('signals_signin_otp', { provider: 'pinnacle' })],
    ['no provider_template_id', otpRow('signals_signin_otp', { provider_template_id: ' ' })],
    ['an undeclared placeholder', otpRow('signals_signin_otp', { body_text: '{{otp}} is your OTP' })],
  ])('refuses to start on a row with %s', (_why, raw) => {
    expect(() => loadOtpTemplateConfigs({ MSG91_TEMPLATE_SIGNALS_SIGNIN_OTP: raw })).toThrow(
      /MSG91_TEMPLATE_SIGNALS_SIGNIN_OTP is invalid/
    );
  });

  it('refuses to start on a duplicate variable name', () => {
    const raw = otpRow('signals_signin_otp', { body_text: '{{num}}', variables: [{ name: 'num' }, { name: 'num' }] });
    expect(() => loadOtpTemplateConfigs({ MSG91_TEMPLATE_SIGNALS_SIGNIN_OTP: raw })).toThrow(/duplicate/);
  });

  it('makes body_text optional for msg91 but not pinnacle', () => {
    const { body_text: _omit, ...noBody } = JSON.parse(otpRow('signals_signin_otp'));
    const rows = loadOtpTemplateConfigs({ MSG91_TEMPLATE_SIGNALS_SIGNIN_OTP: JSON.stringify(noBody) });
    expect(rows.signals_signin_otp.provider_template_id).toBe('flow-signals_signin_otp');
    const pinnacle = { ...noBody, provider: 'pinnacle', variables: [{ name: 'message' }] };
    const parsed = parseTemplateConfig(JSON.stringify(pinnacle), 'signals_signin_otp', 'pinnacle');
    expect('error' in parsed && parsed.error).toMatch(/body_text/);
  });

  it('only accepts from/value on msg91 configs, not pinnacle', () => {
    const msg91 = JSON.parse(otpRow('signals_signin_otp'));
    expect('error' in parseTemplateConfig(JSON.stringify(msg91), 'signals_signin_otp', 'msg91')).toBe(false);
    const pinnacle = { ...msg91, provider: 'pinnacle' };
    const parsed = parseTemplateConfig(JSON.stringify(pinnacle), 'signals_signin_otp', 'pinnacle');
    expect('error' in parsed && parsed.error).toMatch(/variables\.\d\.(from|value)/);
  });

  it('only skips a broken row when Pinnacle is the vendor', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    expect(loadOtpTemplateConfigs({ SMS_PROVIDER: 'pinnacle', MSG91_TEMPLATE_SIGNALS_SIGNIN_OTP: '{' })).toEqual({});
    log.mockRestore();
  });
});

// The v1 path for a configured row: the boot seed turns it into a template, NS
// renders the caller's variables through its contract, and sendRendered posts them.
describe('msg91 sendRendered with a configured OTP template row', () => {
  async function send(raw: string, key: string, variables: Record<string, string>) {
    const row = parseTemplateConfig(raw, key, 'msg91');
    if ('error' in row) throw new Error(String(row.error));
    const t = {
      channel: 'sms',
      providerTemplateId: row.provider_template_id,
      bodyText: row.body_text ?? null,
      variables: row.variables.map((v) => ({
        name: v.name,
        required: v.required ?? true,
        type: v.type ?? 'string',
        sensitive: false,
        raw: false,
        ...(v.urlHosts ? { urlHosts: v.urlHosts } : {}),
        ...(typeof v.from === 'string' ? { from: v.from } : {}),
        ...(typeof v.value === 'string' ? { value: v.value } : {}),
      })),
    } as unknown as TemplateRow;
    const fetchMock = mockFetchOk();
    try {
      const rendered = renderTemplate(t, 'provider', variables);
      const res = await smsProvider.sendRendered({ to: '919000000006', rendered, providerTemplateId: row.provider_template_id });
      return { res, recipient: bodyOf(fetchMock).recipients[0] };
    } finally {
      vi.unstubAllGlobals();
    }
  }

  const keycloak = { message: '123456', url: 'https://jobs.example.in' };

  it.each(['signals_signin_otp', 'aggregator_signup_otp'])('%s sends the row variables: renamed OTP and fixed url', async (key) => {
    const { recipient } = await send(otpRow(key), key, { message: '123456' });
    expect(recipient).toEqual({ mobiles: '919000000006', num: '123456', urg: 'https://example.in' });
  });

  it('refuses to render when a declared variable has no value', async () => {
    await expect(send(otpRow('signals_signin_otp'), 'signals_signin_otp', {})).rejects.toThrow(/missing variable: num/);
  });

  it('enforces urlHosts on a caller-supplied link', async () => {
    const raw = otpRow('signals_signin_otp', {
      variables: [
        { name: 'num', from: 'message' },
        { name: 'urg', from: 'url', type: 'url', urlHosts: ['Jobs.Example.in'] },
      ],
    });
    const ok = await send(raw, 'signals_signin_otp', keycloak);
    expect(ok.recipient).toEqual({ mobiles: '919000000006', num: '123456', urg: 'https://jobs.example.in' });
    await expect(send(raw, 'signals_signin_otp', { message: '1', url: 'https://evil.example' })).rejects.toThrow(/urg/);
  });

  it('sends without an optional (required: false) variable the caller left out', async () => {
    const raw = otpRow('signals_signin_otp', {
      variables: [
        { name: 'num', from: 'message' },
        { name: 'urg', from: 'url', required: false },
      ],
    });
    const { recipient } = await send(raw, 'signals_signin_otp', { message: '123456' });
    expect(recipient).toEqual({ mobiles: '919000000006', num: '123456' });
  });

  it('sends a lone declared `message` under its own name', async () => {
    const raw = otpRow('signals_signin_otp', { body_text: '{{message}} is your OTP', variables: [{ name: 'message' }] });
    const { recipient } = await send(raw, 'signals_signin_otp', { message: '123456' });
    expect(recipient).toEqual({ mobiles: '919000000006', message: '123456' });
  });

  it('MSG91_TEMPLATE_LOGIN_OTP is a configured template for the seed', () => {
    const configs = loadOtpTemplateConfigs({ MSG91_TEMPLATE_LOGIN_OTP: otpRow('login_otp') } as NodeJS.ProcessEnv);
    expect(configs.login_otp.provider_template_id).toBe('flow-login_otp');
  });
});
