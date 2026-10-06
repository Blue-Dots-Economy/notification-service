import { ProviderDefinition, ProviderSendResult } from '../../../types/provider';
import * as metrics from '../../metrics';
import { isRetryableHttpStatus } from './http_status';
import { isTimeoutError, providerTimeoutMs } from '../http';
import { parseTemplateConfig, TemplateConfigFor } from './template_config';

type TemplateConfig = TemplateConfigFor<'msg91'>;

// Sign-in and sign-up OTP keys Keycloak sends (SMS_HTTP_CLIENT_APPS), plus login_otp (Signals guardian
// OTP, and Keycloak's fallback). Each env var holds one JSON template config (see ./template_config),
// with provider "msg91". A login_otp config replaces SMS_LOGIN_OTP_TEMPLATE_ID.
const OTP_TEMPLATE_ENV_VARS: Record<string, string> = {
  login_otp: 'MSG91_TEMPLATE_LOGIN_OTP',
  signals_signin_otp: 'MSG91_TEMPLATE_SIGNALS_SIGNIN_OTP',
  signals_signup_otp: 'MSG91_TEMPLATE_SIGNALS_SIGNUP_OTP',
  aggregator_signin_otp: 'MSG91_TEMPLATE_AGGREGATOR_SIGNIN_OTP',
  aggregator_signup_otp: 'MSG91_TEMPLATE_AGGREGATOR_SIGNUP_OTP',
};

function parseOtpTemplateConfig(raw: string, expectedKey: string): TemplateConfig | string {
  const row = parseTemplateConfig(raw, expectedKey, 'msg91');
  if ('error' in row) return String(row.error);
  const names = row.variables.map((v) => v.name);
  return new Set(names).size === names.length ? row : 'variables has a duplicate name';
}

/** The set OTP template configs by key. A broken one would only fail at send time, so it stops startup while MSG91 is the vendor. */
export function loadOtpTemplateConfigs(env: NodeJS.ProcessEnv = process.env): Record<string, TemplateConfig> {
  const templates: Record<string, TemplateConfig> = {};
  const isActive = (env.SMS_PROVIDER || 'msg91').trim().toLowerCase() === 'msg91';
  for (const [key, setting] of Object.entries(OTP_TEMPLATE_ENV_VARS)) {
    const raw = env[setting]?.trim();
    if (!raw) continue;
    const row = parseOtpTemplateConfig(raw, key);
    if (typeof row === 'string') {
      if (isActive) throw new Error(`msg91: ${setting} is invalid (${row})`);
      console.log(`msg91: ${setting} skipped (${row})`);
      continue;
    }
    templates[key] = row;
  }
  return templates;
}

const OTP_TEMPLATES = loadOtpTemplateConfigs();

export async function sendSmsWithMsg91(
  to: string,
  template_id: string,
  variables: Record<string, string>
): Promise<ProviderSendResult> {
  const phone = to.startsWith('+') ? to.slice(1) : to;

  // MSG91 Flow renders the DLT-approved template from named variables carried
  // per recipient (`{ mobiles, name, link, ... }`), sent under their declared
  // names. The bare-id OTP flow's `##var##` is a template variable named `var`.
  const recipientVars = variables;

  let resp: Response;
  try {
    resp = await fetch('https://control.msg91.com/api/v5/flow', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        authkey: process.env.MSG91_AUTH_KEY!,
      },
      body: JSON.stringify({
        template_id,
        short_url: 0,
        // `mobiles` last: a caller variable named `mobiles` must never override
        // the resolved recipient phone.
        recipients: [{ ...recipientVars, mobiles: phone }],
      }),
      signal: AbortSignal.timeout(providerTimeoutMs()),
    });
  } catch (err) {
    await metrics.incr('ns_sms_send_total', { provider: 'msg91', result: 'failed' });
    return {
      ok: false,
      error: isTimeoutError(err) ? 'provider timeout' : err instanceof Error ? err.message : 'msg91 request failed',
      retryable: true,
    };
  }

  if (!resp.ok) {
    const detail = await resp.text().catch(() => '');
    console.log(`msg91 error ${resp.status}: ${detail.slice(0, 500)}`);
    await metrics.incr('ns_sms_send_total', { provider: 'msg91', result: 'failed' });
    await metrics.incr('ns_sms_provider_error_total', {
      provider: 'msg91',
      code: `HTTP_${resp.status}`,
    });
    return {
      ok: false,
      error: `msg91 http ${resp.status}`,
      retryable: isRetryableHttpStatus(resp.status),
    };
  }

  // MSG91 answers 200 with `{"type":"error"}` for business rejections (e.g. a
  // bad flow id), so a 2xx alone does not mean the send was accepted.
  const payload = await resp.json().catch(() => null);
  const type = String((payload as { type?: unknown } | null)?.type ?? '').toLowerCase();
  if (type === 'error') {
    const detail = String((payload as { message?: unknown } | null)?.message ?? '');
    console.log(`msg91 error (HTTP 200): ${detail.slice(0, 500)}`);
    await metrics.incr('ns_sms_send_total', { provider: 'msg91', result: 'failed' });
    await metrics.incr('ns_sms_provider_error_total', { provider: 'msg91', code: 'BUSINESS' });
    // The vendor understood the request and refused it; a retry would not change that.
    return { ok: false, error: `msg91 rejected: ${detail}`, retryable: false };
  }

  await metrics.incr('ns_sms_send_total', { provider: 'msg91', result: 'ok' });
  return { ok: true };
}

export const smsProvider: ProviderDefinition = {
  name: 'sms',
  vendor: 'msg91',
  renders: 'provider',

  configuredTemplates: Object.values(OTP_TEMPLATES),

  async sendRendered({ to, rendered, providerTemplateId }) {
    if (rendered.mode !== 'provider' || !providerTemplateId) {
      return { ok: false, retryable: false, error: 'rendered mode not supported by msg91' };
    }
    return sendSmsWithMsg91(to, providerTemplateId, rendered.variables);
  },
};
