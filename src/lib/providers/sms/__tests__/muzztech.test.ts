import { afterEach, describe, expect, it, vi } from 'vitest';

// `../../metrics` opens a Redis connection on import; these tests are about the
// request Muzztech receives and how its answer is classified.
const { incr } = vi.hoisted(() => ({ incr: vi.fn(async () => {}) }));
vi.mock('../../../metrics', () => ({
  incr,
  setGauge: vi.fn(async () => {}),
  renderPrometheus: vi.fn(async () => ''),
}));

import { muzztechSmsProvider, sendMuzztechRendered } from '../muzztech';
import { selectSmsProvider } from '../index';
import type { RenderedSendArgs } from '../../../../types/provider';

const ENV = { MUZZTECH_API_KEY: 'test-key', MUZZTECH_SENDER_NAME: 'ENVSND' } as unknown as NodeJS.ProcessEnv;
const OK = { success: true, message: 'Message submitted successfully', data: { messageid: 'TXNnSWQ=', totnumber: 1 } };

function args(overrides: Partial<RenderedSendArgs> = {}): RenderedSendArgs {
  return {
    to: '+91 90000 00001',
    rendered: { mode: 'ns', channel: 'sms', text: '123456 is your OTP – ROJMRT', messageType: 'UNI' },
    providerTemplateId: '1777000000000000001',
    dlt: { senderId: 'ROJMRT' },
    ...overrides,
  };
}

function mockFetch(payload: unknown, status = 200, jsonFails = false) {
  const fetchMock = vi.fn().mockResolvedValue({
    ok: status >= 200 && status < 300,
    status,
    json: jsonFails ? async () => { throw new SyntaxError('bad json'); } : async () => payload,
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

function formOf(fetchMock: ReturnType<typeof vi.fn>) {
  return new URLSearchParams((fetchMock.mock.calls[0]![1] as { body: string }).body);
}

afterEach(() => {
  vi.unstubAllGlobals();
  incr.mockClear();
});

describe('sendMuzztechRendered', () => {
  it('posts the rendered text as a form and returns the message id', async () => {
    const fetchMock = mockFetch(OK);
    const result = await sendMuzztechRendered(args(), ENV);

    expect(result).toEqual({ ok: true, provider_message_id: 'TXNnSWQ=' });
    expect(fetchMock.mock.calls[0]![0]).toBe('https://connect.muzztech.com/api/sms/send');
    const form = formOf(fetchMock);
    expect(Object.fromEntries(form)).toEqual({
      api_key: 'test-key',
      sender_name: 'ROJMRT',
      phone_number: '919000000001',
      template_id: '1777000000000000001',
      message: '123456 is your OTP – ROJMRT',
    });
    expect(incr).toHaveBeenCalledWith('ns_sms_send_total', { provider: 'muzztech', result: 'ok' });
  });

  it('uses MUZZTECH_SENDER_NAME when the template has no sender id', async () => {
    const fetchMock = mockFetch(OK);
    await sendMuzztechRendered(args({ dlt: { senderId: '  ' } }), ENV);
    expect(formOf(fetchMock).get('sender_name')).toBe('ENVSND');
  });

  it('uses MUZZTECH_BASE_URL when set', async () => {
    const fetchMock = mockFetch(OK);
    await sendMuzztechRendered(args(), { ...ENV, MUZZTECH_BASE_URL: 'https://muzz.test/' } as NodeJS.ProcessEnv);
    expect(fetchMock.mock.calls[0]![0]).toBe('https://muzz.test/api/sms/send');
  });

  it.each([
    ['no API key', { MUZZTECH_SENDER_NAME: 'ENVSND' }, {}],
    ['no sender anywhere', { MUZZTECH_API_KEY: 'test-key' }, { dlt: {} }],
  ])('fails permanently without calling Muzztech: %s', async (_name, env, over) => {
    const fetchMock = mockFetch(OK);
    const result = await sendMuzztechRendered(args(over), env as unknown as NodeJS.ProcessEnv);
    expect(result).toMatchObject({ ok: false, retryable: false });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    ['provider-rendered content', { rendered: { mode: 'provider', channel: 'sms', providerTemplateId: 'x', variables: {} } }],
    ['a non-sms channel', { rendered: { mode: 'ns', channel: 'email', subject: 's', html: null, text: 't' } }],
    ['no DLT template id', { providerTemplateId: null }],
  ] as const)('refuses %s without calling Muzztech', async (_name, over) => {
    const fetchMock = mockFetch(OK);
    const result = await sendMuzztechRendered(args(over as Partial<RenderedSendArgs>), ENV);
    expect(result).toMatchObject({ ok: false, retryable: false });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    [401, false],
    [422, false],
    [429, true],
    [408, true],
    [502, true],
  ])('HTTP %i is retryable=%s and counted by status', async (status, retryable) => {
    mockFetch({ success: false, message: 'Unauthorized or inactive user.' }, status);
    const result = await sendMuzztechRendered(args(), ENV);
    expect(result).toMatchObject({ ok: false, retryable, error: `muzztech http ${status}` });
    expect(incr).toHaveBeenCalledWith('ns_sms_provider_error_total', { provider: 'muzztech', code: `HTTP_${status}` });
  });

  it('treats a 200 without success:true as a permanent rejection', async () => {
    mockFetch({ success: false, message: 'Insufficient credits' });
    const result = await sendMuzztechRendered(args(), ENV);
    expect(result).toEqual({ ok: false, retryable: false, error: 'muzztech rejected the send: Insufficient credits' });
    expect(incr).toHaveBeenCalledWith('ns_sms_provider_error_total', { provider: 'muzztech', code: 'OTHER' });
  });

  it('retries a non-JSON 200', async () => {
    mockFetch(null, 200, true);
    const result = await sendMuzztechRendered(args(), ENV);
    expect(result).toMatchObject({ ok: false, retryable: true });
    expect(incr).toHaveBeenCalledWith('ns_sms_provider_error_total', { provider: 'muzztech', code: 'OTHER' });
  });

  it('retries a timeout and a network error without leaking the request', async () => {
    const timeout = Object.assign(new Error('aborted'), { name: 'TimeoutError' });
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(timeout));
    expect(await sendMuzztechRendered(args(), ENV)).toEqual({ ok: false, retryable: true, error: 'provider timeout' });

    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('connect failed api_key=test-key 919000000001')));
    const result = await sendMuzztechRendered(args(), ENV);
    expect(result).toEqual({ ok: false, retryable: true, error: 'muzztech request failed' });
  });
});

describe('muzztechSmsProvider', () => {
  it('is selected by SMS_PROVIDER=muzztech under the sms channel', () => {
    const provider = selectSmsProvider({ SMS_PROVIDER: ' Muzztech ' } as unknown as NodeJS.ProcessEnv);
    expect(provider).toBe(muzztechSmsProvider);
    expect(provider).toMatchObject({ name: 'sms', vendor: 'muzztech', renders: 'ns' });
  });

  it('refuses the legacy /notify path permanently', async () => {
    const fetchMock = mockFetch(OK);
    const result = await muzztechSmsProvider.send({ to: '9000000001', template_id: 'x', variables: {} });
    expect(result).toMatchObject({ ok: false, retryable: false });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
