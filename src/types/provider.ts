import type { TemplateConfig } from '../lib/providers/sms/template_config';
import type { Rendered } from '../lib/templates/render';
import type { Email_attachment } from '../lib/providers/email/sendMailCore';

/**
 * Outcome of one provider send.
 *
 * The worker retries any failure up to `MAX_RETRIES` unless `retryable` is
 * `false`, which ends the delivery with no further retries (dead-letter, drop
 * or fall-through), so a permanent misconfiguration surfaces at once.
 */
export interface ProviderSendResult {
  ok: boolean;
  error?: string;
  retryable?: boolean;
  /** Provider-side handle for the send, stored as delivery_attempt.provider_message_id. */
  provider_message_id?: string;
}

/** Content NS already rendered and validated (Send API v1). */
export interface RenderedSendArgs {
  to: string;
  rendered: Rendered;
  providerTemplateId: string | null;
  /** Per-template DLT identifiers; a non-null value overrides the env config. */
  dlt?: {
    senderId?: string | null;
    dltEntityId?: string | null;
    dltHeaderId?: string | null;
    dltTagId?: string | null;
  };
  email?: { cc?: string[]; replyTo?: string; attachments?: Email_attachment[] };
  job_id?: string;
}

export interface ProviderDefinition {
  name: string;
  /**
   * The vendor behind this channel in this deployment ('smtp', 'msg91',
   * 'pinnacle', 'twilio'). DLT and Meta template ids are per vendor, so a
   * template whose vendor differs from the deployment's is refused, not sent.
   */
  vendor: string;
  /**
   * Who turns a template into the delivered text: 'ns' renders the stored body
   * here (email, Pinnacle); 'provider' sends an approved template id plus
   * variables and the vendor renders (MSG91 Flow, Twilio Content).
   */
  renders: 'ns' | 'provider';
  /** Template rows this deployment configured for the vendor; seeded into the registry at boot. */
  configuredTemplates?: TemplateConfig[];
  /**
   * Send content NS already rendered and validated (Send API v1). Never re-render.
   * A rendered mode or channel this vendor cannot send is a permanent failure.
   */
  sendRendered: (args: RenderedSendArgs) => Promise<ProviderSendResult>;
}
