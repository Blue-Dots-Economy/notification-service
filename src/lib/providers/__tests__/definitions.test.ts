import { beforeEach, describe, expect, it, vi } from 'vitest';
vi.mock('../../metrics', () => ({ incr: vi.fn(async () => {}), setGauge: vi.fn(async () => {}) }));
vi.mock('nodemailer', () => ({
  default: { createTransport: () => ({ sendMail: vi.fn() }) },
  createTransport: () => ({ sendMail: vi.fn() }),
}));

const { emailProvider } = await import('../email/mailer');
const { pinnacleSmsProvider } = await import('../sms/pinnacle');
const { smsProvider: msg91Provider } = await import('../sms/msg91');
const { whatsappProvider } = await import('../whatsapp/twilio');

// Providers send content rendered at accept and nothing else. SMS vendors also
// expose the template rows configured for them, which the boot seed registers.
describe('provider definitions', () => {
  it.each([
    ['email', emailProvider, 'smtp', 'ns', false],
    ['msg91', msg91Provider, 'msg91', 'provider', true],
    ['pinnacle', pinnacleSmsProvider, 'pinnacle', 'ns', true],
    ['twilio', whatsappProvider, 'twilio', 'provider', false],
  ])('%s is {name, vendor, renders, sendRendered} plus its configured templates', (_label, def, vendor, renders, configured) => {
    const keys = ['name', 'renders', 'sendRendered', 'vendor', ...(configured ? ['configuredTemplates'] : [])];
    expect(Object.keys(def).sort()).toEqual(keys.sort());
    expect(def).toMatchObject({ vendor, renders });
    expect(typeof def.sendRendered).toBe('function');
  });
});

describe('twilio sendRendered', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ sid: 'SM1', status: 'queued', error_code: null, error_message: null }), { status: 201 })));
  });

  it('sends the approved content sid with the validated variables', async () => {
    const res = await whatsappProvider.sendRendered({
      to: '+919999999999', providerTemplateId: 'HX1',
      rendered: { mode: 'provider', channel: 'whatsapp', providerTemplateId: 'HX1', variables: { name: 'A' } },
    });
    expect(res.ok).toBe(true);
    const params = new URLSearchParams((vi.mocked(fetch).mock.calls[0]![1] as RequestInit).body as string);
    expect(params.get('ContentSid')).toBe('HX1');
    expect(JSON.parse(params.get('ContentVariables')!)).toEqual({ name: 'A' });
  });

  it('refuses content with no provider template id', async () => {
    const res = await whatsappProvider.sendRendered({
      to: '+919999999999', providerTemplateId: null,
      rendered: { mode: 'provider', channel: 'whatsapp', providerTemplateId: 'other', variables: {} } as never,
    });
    expect(res).toMatchObject({ ok: false, retryable: false });
    expect(fetch).not.toHaveBeenCalled();
  });
});
