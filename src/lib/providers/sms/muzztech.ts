import { z } from 'zod';
import { ProviderDefinition, ProviderSendResult, RenderedSendArgs } from '../../../types/provider';
import * as metrics from '../../metrics';
import { isRetryableHttpStatus } from './http_status';
import { isTimeoutError, providerTimeoutMs } from '../http';
import { errorCodeLabel, normalisePhone } from './pinnacle';

/**
 * Muzztech SMS provider (#214), Send API v1 only.
 *
 * Like Pinnacle, Muzztech renders nothing: NS sends the final text plus the DLT
 * template id. Templates live in the NS registry with `provider: 'muzztech'`.
 * Muzztech answers 200 for an unknown template id and fails it at delivery, so
 * "ok" here means submitted, not delivered.
 */

const DEFAULT_BASE_URL = 'https://connect.muzztech.com';

const send = (ok: boolean) =>
  metrics.incr('ns_sms_send_total', { provider: 'muzztech', result: ok ? 'ok' : 'failed' });

async function failed(error: string, retryable: boolean, code?: string): Promise<ProviderSendResult> {
  await send(false);
  if (code) await metrics.incr('ns_sms_provider_error_total', { provider: 'muzztech', code: errorCodeLabel(code) });
  return { ok: false, error, retryable };
}

export async function sendMuzztechRendered(
  { to, rendered, providerTemplateId, dlt }: RenderedSendArgs,
  env = process.env
): Promise<ProviderSendResult> {
  if (rendered.mode !== 'ns' || rendered.channel !== 'sms' || !providerTemplateId) {
    return failed('rendered mode not supported by muzztech', false);
  }
  const apiKey = env.MUZZTECH_API_KEY?.trim();
  const sender = dlt?.senderId?.trim() || env.MUZZTECH_SENDER_NAME?.trim();
  if (!apiKey || !sender) {
    return failed('muzztech is not configured: MUZZTECH_API_KEY and a sender are required', false);
  }

  const form = new URLSearchParams({
    api_key: apiKey,
    sender_name: sender,
    // Muzztech left `+91…` numbers undelivered in testing; send digits only.
    phone_number: normalisePhone(to),
    template_id: providerTemplateId,
    message: rendered.text,
  });

  let payload: any;
  try {
    const baseUrl = (env.MUZZTECH_BASE_URL || DEFAULT_BASE_URL).replace(/\/+$/, '');
    const resp = await fetch(`${baseUrl}/api/sms/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body: form.toString(),
      signal: AbortSignal.timeout(providerTimeoutMs(env)),
    });
    if (!resp.ok) {
      return failed(`muzztech http ${resp.status}`, isRetryableHttpStatus(resp.status), `HTTP_${resp.status}`);
    }
    try {
      payload = await resp.json();
    } catch {
      return failed('muzztech returned a non-JSON body', true, 'OTHER');
    }
  } catch (err) {
    // Only the message: the error object can carry the request (phone, key).
    return failed(isTimeoutError(err) ? 'provider timeout' : 'muzztech request failed', true);
  }

  if (payload?.success !== true) {
    const message = typeof payload?.message === 'string' ? `: ${payload.message}` : '';
    return failed(`muzztech rejected the send${message}`, false, 'OTHER');
  }
  await send(true);
  const messageId = payload?.data?.messageid;
  return { ok: true, provider_message_id: typeof messageId === 'string' ? messageId : undefined };
}

export const muzztechSmsProvider: ProviderDefinition = {
  name: 'sms',
  vendor: 'muzztech',
  renders: 'ns',

  // Legacy /notify is not supported; these fields go with #157.
  templates: {},
  schema: z.record(z.string(), z.string()),
  async send() {
    return { ok: false, retryable: false, error: 'muzztech supports Send API v1 only' };
  },

  sendRendered: (args) => sendMuzztechRendered(args),
};
