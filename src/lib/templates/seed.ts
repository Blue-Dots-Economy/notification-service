import { loadSeedCatalogues, seedCatalogue, type LoadedCatalogue } from '../catalogue/seed';
import type { QueryConfig } from 'pg';
import { getPool } from '../db/client';
import { describeDbError } from '../db/errors';
import { providers } from '../providers';
import { currentNetwork, NetworkNotConfigured } from '../network';
import { TemplateError } from './errors';
import { isOtpTemplate } from '../audit/redact';
import type { VariableSpec } from '../db/schema';
import type { TemplateConfig } from '../providers/sms/template_config';
import { createTemplateDraft, isUntouchedSeedDraft, listTemplates, publishTemplate, reapplySeedDraft, SEED_ACTOR, type TemplateDraftInput } from './repo';

const SEED_LOCK = 'notification-service:seed';
/** Server-side bound on the seed-lock wait; the client bound sits just above it. */
const LOCK_WAIT_STATEMENT_TIMEOUT = '120s';
const LOCK_WAIT_QUERY_TIMEOUT_MS = 125_000;

type SeedOutcome = 'seeded_active' | 'seeded_draft' | 'exists' | 'skipped_no_network' | 'skipped_no_id';

/**
 * The login_otp id this deployment explicitly configured for its SMS vendor, or
 * undefined. Read from the environment directly rather than the provider map:
 * msg91's map falls back to a hardcoded legacy flow id, which must never be
 * published into the registry (the seed would never revisit it).
 */
function configuredLoginOtpId(sms: { vendor: string; templates: Record<string, string> }): string | undefined {
  const id = sms.vendor === 'msg91' ? process.env.SMS_LOGIN_OTP_TEMPLATE_ID : sms.templates.login_otp;
  return id?.trim() || undefined;
}

/**
 * Bring the SMS templates the deployment configured — `login_otp` and the
 * vendor's template rows — into the registry, so they resolve from the first deploy. Runs every
 * boot and does nothing once a login_otp row exists for the deployment's
 * current SMS vendor: an admin's edits always win over environment defaults.
 * If rows exist only for another vendor (the deployment switched vendor), the
 * current vendor's configured template is seeded and published, which retires
 * the old vendor's active row — its ids mean nothing to the new vendor.
 *
 * Then every template and policy in `catalogues` that has no row yet is
 * created and published (existing rows always win); the login_otp outcome is
 * still what this returns. Without `catalogues`, the `NS_SEED_FILE` files are
 * loaded and checked first, before the network check or any database work, so
 * a bad one always throws `CatalogueError` and nothing, login_otp included, is
 * seeded.
 *
 * Replicas booting together serialise on a session advisory lock held on a
 * dedicated connection, so the existence check and the create+publish cannot
 * interleave across replicas.
 */
export async function seedBuiltinTemplates(catalogues?: readonly LoadedCatalogue[]): Promise<SeedOutcome> {
  const loaded = catalogues ?? (await loadSeedCatalogues());
  try {
    currentNetwork();
  } catch (e) {
    if (e instanceof NetworkNotConfigured) return 'skipped_no_network';
    throw e;
  }
  const client = await getPool().connect();
  let releaseErr: Error | undefined;
  const destroyOn = (e: unknown): never => {
    // The session may hold the lock or a raised timeout: hand the error to
    // release so the pool destroys this connection instead of reusing it.
    releaseErr = e instanceof Error ? e : new Error(String(e));
    throw e;
  };
  try {
    // Only the lock wait is raised: a replica booting beside one that is still
    // seeding a large catalogue waits for it instead of skipping its own seed.
    // The seeding itself runs on other pool connections at the normal bounds.
    try {
      await client.query(`SET statement_timeout = '${LOCK_WAIT_STATEMENT_TIMEOUT}'`);
      await client.query({
        text: 'SELECT pg_advisory_lock(hashtext($1))',
        values: [SEED_LOCK],
        query_timeout: LOCK_WAIT_QUERY_TIMEOUT_MS,
      } as QueryConfig);
      await client.query('RESET statement_timeout');
    } catch (e) {
      // A client-side timeout leaves the lock request running on the server,
      // so this connection may still acquire the lock: never reuse it.
      destroyOn(e);
    }
    try {
      return await seedLocked(loaded);
    } finally {
      try {
        await client.query(`SELECT pg_advisory_unlock(hashtext('${SEED_LOCK}'))`);
      } catch (e) {
        destroyOn(e);
      }
    }
  } finally {
    client.release(releaseErr);
  }
}

/** Seeds catalogues already loaded by `loadSeedCatalogues`; an error is logged and the boot continues. */
export async function seedAtBoot(catalogues: readonly LoadedCatalogue[]): Promise<void> {
  try {
    console.log(`Built-in templates: ${await seedBuiltinTemplates(catalogues)}`);
  } catch (err) {
    console.error('Built-in template seeding failed:', describeDbError(err));
  }
}

async function seedLocked(catalogues: readonly LoadedCatalogue[]): Promise<SeedOutcome> {
  const outcome = await seedLoginOtp();
  await seedConfiguredTemplates();
  for (const { path, catalogue } of catalogues) {
    const report = await seedCatalogue(catalogue);
    // Counts only: the report never carries template bodies or variable values.
    console.log(`catalogue ${path} (version ${catalogue.version}) seeded: ${JSON.stringify(report)}`);
  }
  return outcome;
}

type SeedValues = Pick<TemplateDraftInput, 'locale' | 'providerTemplateId' | 'bodyText' | 'variables' | 'approvalRef'>;

function configuredRowValues(row: TemplateConfig): SeedValues {
  // A caller-supplied value on an OTP template is the code itself, so it is sensitive unless the row says otherwise.
  const otp = isOtpTemplate(row.template_key);
  return {
    locale: row.locale,
    providerTemplateId: row.provider_template_id,
    bodyText: row.body_text ?? null,
    approvalRef: row.approval_ref ?? null,
    variables: row.variables.map((v) => ({
      name: v.name,
      required: v.required ?? true,
      type: (v.type ?? 'string') as VariableSpec['type'],
      sensitive: v.sensitive ?? (otp && typeof v.value !== 'string'),
      raw: false,
      ...(v.urlHosts ? { urlHosts: v.urlHosts } : {}),
      ...(typeof v.from === 'string' ? { from: v.from } : {}),
      ...(typeof v.value === 'string' ? { value: v.value } : {}),
    })),
  };
}

async function seedLoginOtp(): Promise<SeedOutcome> {
  const sms = providers.sms;
  if (!sms) {
    console.log('login_otp is not configured for the SMS provider; template not seeded');
    return 'skipped_no_id';
  }
  const row = sms.configuredTemplates?.find((r) => r.template_key === 'login_otp');
  if (row) return seedSmsTemplate(sms.vendor, 'login_otp', configuredRowValues(row));
  const id = configuredLoginOtpId(sms);
  const msg91 = sms.vendor === 'msg91';
  if (msg91 && id) {
    const upgraded = await upgradeSeededMsg91LoginOtp();
    if (upgraded) return upgraded;
  }
  const body = sms.bodies?.login_otp || process.env.SMS_LOGIN_OTP_BODY || null;
  return seedSmsTemplate(
    sms.vendor,
    'login_otp',
    id
      ? {
          providerTemplateId: id,
          bodyText: msg91 ? msg91OtpBody(body) : body,
          variables: [msg91 ? MSG91_OTP_VARIABLE : { name: 'message', required: true, type: 'string', sensitive: true, raw: false }],
        }
      : undefined,
  );
}

/** MSG91's bare-id OTP flow has one placeholder, `##var##`; callers send the code as `message`. */
const MSG91_OTP_VARIABLE: VariableSpec = { name: 'var', from: 'message', required: true, type: 'string', sensitive: true, raw: false };

function msg91OtpBody(body: string | null): string | null {
  return body?.split('{{message}}').join('{{var}}') ?? null;
}

/**
 * Republish the seed's own msg91 login_otp under the `var` contract when its
 * active row declares a lone `message`: sent as declared, that name would fill
 * no placeholder and MSG91 would deliver the SMS without the code. Only rows
 * the seed created and published qualify; an admin's row is left alone.
 */
async function upgradeSeededMsg91LoginOtp(): Promise<SeedOutcome | undefined> {
  const own = (await listTemplates({ channel: 'sms', templateKey: 'login_otp' })).filter((t) => t.provider === 'msg91');
  const active = own.find((t) => t.status === 'active');
  const bySeed = own.every((t) => t.createdBy === SEED_ACTOR && (t.publishedBy == null || t.publishedBy === SEED_ACTOR));
  const vars = active?.variables ?? [];
  if (!active || !bySeed || vars.length !== 1 || vars[0]!.name !== 'message' || vars[0]!.from !== undefined) return undefined;

  const draft = await createTemplateDraft(
    {
      channel: 'sms',
      templateKey: 'login_otp',
      locale: active.locale,
      providerTemplateId: active.providerTemplateId,
      bodyText: msg91OtpBody(active.bodyText),
      approvalRef: active.approvalRef,
      variables: [{ ...MSG91_OTP_VARIABLE, sensitive: vars[0]!.sensitive }],
    },
    SEED_ACTOR,
  );
  try {
    await publishTemplate(draft.id, SEED_ACTOR);
    console.log('login_otp republished for msg91 with the var contract');
    return 'seeded_active';
  } catch (e) {
    if (e instanceof TemplateError) {
      console.warn(`login_otp var contract left as a draft: ${e.code}`);
      return 'seeded_draft';
    }
    throw e;
  }
}

/** Every other SMS template row the deployment configured for its vendor, seeded like login_otp. */
async function seedConfiguredTemplates(): Promise<void> {
  const sms = providers.sms;
  const network = currentNetwork();
  const rows = (sms?.configuredTemplates ?? []).filter((r) => r.template_key !== 'login_otp' && r.network === network);
  if (!sms || rows.length === 0) return;
  const counts: Record<string, number> = {};
  for (const row of rows) {
    const outcome = await seedSmsTemplate(sms.vendor, row.template_key, configuredRowValues(row));
    counts[outcome] = (counts[outcome] ?? 0) + 1;
  }
  console.log(`configured sms templates seeded: ${JSON.stringify(counts)}`);
}

/**
 * Create and publish one SMS template from deployment config, unless a row for
 * the current vendor exists; only the seed's own untouched drafts are retried.
 */
async function seedSmsTemplate(vendor: string, templateKey: string, values: SeedValues | undefined): Promise<SeedOutcome> {
  const existing = await listTemplates({ channel: 'sms', templateKey });
  const own = existing.filter((t) => t.provider === vendor);
  // Only the seed's own untouched drafts are retried (e.g. the id was set
  // before the body); anything an admin made, edited or published wins.
  if (own.length > 0 && !own.every(isUntouchedSeedDraft)) return 'exists';

  if (!values) {
    console.log(`${templateKey} is not configured for the SMS provider; template not seeded`);
    return 'skipped_no_id';
  }

  let draftId: string;
  if (own.length > 0) {
    const latest = own.reduce((a, b) => (b.version > a.version ? b : a));
    const { locale: _locale, ...patch } = values;
    try {
      draftId = (await reapplySeedDraft(latest.id, patch)).id;
    } catch (e) {
      // An admin edited it since the listing: theirs wins.
      if (e instanceof TemplateError && e.code === 'invalid_state') return 'exists';
      throw e;
    }
  } else {
    draftId = (await createTemplateDraft({ channel: 'sms', templateKey, ...values }, 'system:seed')).id;
  }
  try {
    await publishTemplate(draftId, 'system:seed');
    return 'seeded_active';
  } catch (e) {
    if (e instanceof TemplateError) {
      console.warn(`${templateKey} seeded as a draft (retried next boot): ${e.code}`);
      return 'seeded_draft';
    }
    throw e;
  }
}
