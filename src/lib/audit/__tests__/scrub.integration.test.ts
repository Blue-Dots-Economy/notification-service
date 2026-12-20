import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import redis from '../../redis';
import { closeDb, getPool } from '../../db/client';
import { runMigrations } from '../../db/migrate';
import { recordAccepted, upsertAttempt, type AcceptedRecord } from '../store';
import { toAcceptedRecord } from '../redact';
import { maskRecipient } from '../recipient';
import { SCRUB_DONE_KEY, scrubEndedRecords } from '../scrub';
import type { Job } from 'src/types';

const PHONE = '+919812345678';
const EMAIL = 'asha@example.in';

beforeAll(async () => { await runMigrations(); });
afterAll(async () => { await closeDb(); redis.disconnect(); });
beforeEach(async () => {
  await getPool().query(`DELETE FROM delivery_attempt; DELETE FROM notification_event;`);
  await redis.del(SCRUB_DONE_KEY);
});

/** This process has been up for less than one maintenance interval. */
const JUST_BOOTED = { sinceBootMs: 1_000, intervalMs: 60_000 };
/** This process has been up for longer than one maintenance interval. */
const LONG_UP = { sinceBootMs: 120_000, intervalMs: 60_000 };

/** A row as a pre-masking build wrote it: full `to` in the payload, full job copy. */
function oldFormat(status: 'queued' | 'failed', to: unknown, error: string | null = null) {
  const eventId = randomUUID();
  const attemptId = randomUUID();
  const job = { job_id: randomUUID(), channel: 'sms', priority: 'other', to: PHONE, template_id: 't', variables: {} };
  return { eventId, attemptId, status, to, job, error };
}

async function insertOld(r: ReturnType<typeof oldFormat>) {
  const rank = r.status === 'queued' ? 0 : 4;
  await getPool().query(
    `INSERT INTO notification_event (id, created_at, correlation_id, network, source, priority, status, payload)
     VALUES ($1::uuid, now(), $1::text, 'n', 's', 'other', $2, $3::jsonb)`,
    [r.eventId, r.status === 'queued' ? 'accepted' : 'failed', JSON.stringify({ to: r.to, variables: { name: 'Asha' } })],
  );
  await getPool().query(
    `INSERT INTO delivery_attempt (id, created_at, notification_event_id, channel, template_id, attempt_no, status, status_rank, recoverable, job, error)
     SELECT $1, created_at, id, 'sms', 't', 1, $3, $4, true, $5::jsonb, $6 FROM notification_event WHERE id = $2`,
    [r.attemptId, r.eventId, r.status, rank, JSON.stringify(r.job), r.error],
  );
}

const eventTo = async (id: string) =>
  (await getPool().query(`SELECT payload->'to' AS to FROM notification_event WHERE id = $1`, [id])).rows[0].to;
const attempt = async (id: string) =>
  (await getPool().query(`SELECT job, error FROM delivery_attempt WHERE id = $1`, [id])).rows[0];

describe('scrubEndedRecords', () => {
  it('masks old payloads, drops ended job copies, keeps open ones, and is idempotent', async () => {
    const ended = oldFormat('failed', PHONE, `invalid number ${PHONE.slice(1)}`);
    const open = oldFormat('queued', { email: EMAIL, phone: PHONE });
    const legacyArray = oldFormat('failed', [EMAIL, 'b@x.in']);
    for (const r of [ended, open, legacyArray]) await insertOld(r);

    expect(await scrubEndedRecords(JUST_BOOTED)).toEqual({ events: 3, attempts: 2, skipped: false });

    expect(await eventTo(ended.eventId)).toEqual(maskRecipient(PHONE));
    expect(await eventTo(open.eventId)).toEqual({ email: maskRecipient(EMAIL), phone: maskRecipient(PHONE) });
    expect(await eventTo(legacyArray.eventId)).toEqual([maskRecipient(EMAIL), maskRecipient('b@x.in')]);
    expect(await attempt(ended.attemptId)).toEqual({ job: null, error: 'invalid number ***5678' });
    expect((await attempt(legacyArray.attemptId)).job).toBeNull();
    // Open: recovery may still need to re-send it.
    expect((await attempt(open.attemptId)).job).toEqual(open.job);

    const after = (await getPool().query(`SELECT payload FROM notification_event ORDER BY id`)).rows;
    expect(await scrubEndedRecords(JUST_BOOTED)).toEqual({ events: 0, attempts: 0, skipped: false });
    expect((await getPool().query(`SELECT payload FROM notification_event ORDER BY id`)).rows).toEqual(after);
  });

  it('pages through more rows than one batch', async () => {
    const rows = Array.from({ length: 7 }, () => oldFormat('failed', PHONE));
    for (const r of rows) await insertOld(r);
    expect(await scrubEndedRecords({ ...JUST_BOOTED, batchSize: 3 })).toEqual({ events: 7, attempts: 7, skipped: false });
    const left = await getPool().query(`SELECT count(*)::int AS n FROM delivery_attempt WHERE job IS NOT NULL`);
    expect(left.rows[0].n).toBe(0);
  });

  it.each([
    ['legacy array of strings', [EMAIL, PHONE]],
    ['array holding a plain object', [{ email: EMAIL }, PHONE]],
    ['object holding an array', { email: [EMAIL, 'b@x.in'] }],
    ['number', 919812345678],
  ])('masks %s once; the next run selects and changes nothing', async (_label, to) => {
    const row = oldFormat('failed', to);
    await insertOld(row);
    expect(await scrubEndedRecords(JUST_BOOTED)).toEqual({ events: 1, attempts: 1, skipped: false });
    const masked = await eventTo(row.eventId);
    expect(JSON.stringify(masked)).not.toMatch(/asha@|b@x\.in|9812345678/);
    expect(await scrubEndedRecords(JUST_BOOTED)).toEqual({ events: 0, attempts: 0, skipped: false });
    expect(await eventTo(row.eventId)).toEqual(masked);
  });
});

describe('scrubEndedRecords — done key', () => {
  it('a clean pass soon after boot does not set the key (an old pod may still write)', async () => {
    expect(await scrubEndedRecords(JUST_BOOTED)).toEqual({ events: 0, attempts: 0, skipped: false });
    expect(await redis.exists(SCRUB_DONE_KEY)).toBe(0);
  });

  it('a pass that changed rows does not set the key, even long after boot', async () => {
    await insertOld(oldFormat('failed', PHONE));
    expect(await scrubEndedRecords(LONG_UP)).toEqual({ events: 1, attempts: 1, skipped: false });
    expect(await redis.exists(SCRUB_DONE_KEY)).toBe(0);
  });

  it('a clean pass past one interval sets the key with no TTL; later runs skip', async () => {
    expect(await scrubEndedRecords(LONG_UP)).toEqual({ events: 0, attempts: 0, skipped: false });
    expect(await redis.exists(SCRUB_DONE_KEY)).toBe(1);
    expect(await redis.ttl(SCRUB_DONE_KEY)).toBe(-1);

    // While the key exists nothing is read or written, even a dirty row.
    const row = oldFormat('failed', PHONE);
    await insertOld(row);
    expect(await scrubEndedRecords(LONG_UP)).toEqual({ events: 0, attempts: 0, skipped: true });
    expect(await eventTo(row.eventId)).toBe(PHONE);

    // Deleting the key forces a re-run.
    await redis.del(SCRUB_DONE_KEY);
    expect(await scrubEndedRecords(LONG_UP)).toEqual({ events: 1, attempts: 1, skipped: false });
  });
});

describe('upsertAttempt against Postgres', () => {
  function job(): Job {
    const ids = {
      eventId: randomUUID(), attemptId: randomUUID(), createdAt: new Date().toISOString(),
      correlationId: 'c', source: 's', network: 'n',
    };
    return {
      job_id: randomUUID(), channel: 'sms', priority: 'other', to: PHONE, template_id: 't',
      variables: { name: 'Asha' }, audit: { ...ids, recipients: { phone: PHONE } },
    } as unknown as Job;
  }

  it('writes the event masked and keeps the job copy only while the attempt is open', async () => {
    const j = job();
    const rec: AcceptedRecord = toAcceptedRecord(j, 'api');
    await recordAccepted(rec);
    expect(await eventTo(rec.ids.eventId)).toEqual({ phone: maskRecipient(PHONE) });
    expect((await attempt(rec.ids.attemptId)).job).toMatchObject({ to: PHONE });

    await upsertAttempt(rec, { status: 'dispatching', attemptNo: 1 });
    expect((await attempt(rec.ids.attemptId)).job).toMatchObject({ to: PHONE });

    await upsertAttempt(rec, { status: 'sent', attemptNo: 1 });
    expect((await attempt(rec.ids.attemptId)).job).toBeNull();

    const all = JSON.stringify((await getPool().query(
      `SELECT e.payload, a.job, a.error FROM notification_event e JOIN delivery_attempt a ON a.notification_event_id = e.id`,
    )).rows);
    expect(all).not.toContain('9812345678');
  });

  it('a failed stamp stores the error with the recipient replaced', async () => {
    const rec = toAcceptedRecord(job(), 'api');
    await recordAccepted(rec);
    await upsertAttempt(rec, { status: 'failed', attemptNo: 1, error: `rejected ${PHONE}` });
    expect(await attempt(rec.ids.attemptId)).toEqual({ job: null, error: 'rejected ***5678' });
  });
});
