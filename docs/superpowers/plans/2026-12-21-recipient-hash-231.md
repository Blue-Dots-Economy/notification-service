# Recipient keyed hash + last 4 (notification-service #231) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** No ended delivery record in Postgres holds a full recipient. The event row keeps a keyed hash and a short display form; the full recipient lives only in the attempt's job copy while that attempt is open.

**Architecture:** The event payload is written masked from the start (`toAcceptedRecord`), so every writer of the event row (accept insert, worker upsert, fall-through, DLQ replay, recovery) writes the same masked `to`. The attempt's job copy (`delivery_attempt.job`, used only by recovery for open attempts) is set to NULL in the same statement that makes the attempt terminal. A periodic sweep masks rows written before this change and nulls any job copy left on a terminal attempt (a failed best-effort stamp, old rows). Provider error text has the recipient replaced by its display form before it is stored.

**Tech Stack:** Fastify 5, TypeScript (CommonJS, Node16), drizzle `sql`, Postgres (partitioned audit tables), vitest.

**Spec:** Issue Blue-Dots-Economy/notification-service#231 ("Delivery records keep a keyed hash and the last 4 digits of the recipient; the full recipient is kept only while a send is pending. Done when: no completed record holds a full recipient."), Story #228, Signals rebuild sign-off (bluedots-program#41).

## Global Constraints

- New env `NS_RECIPIENT_HASH_KEY`: required, at least 32 bytes (hex or base64 text accepted as given, length of the string ≥ 32); missing or short fails boot via `validateBootConfig`. Never logged.
- Hash: `HMAC-SHA256(key, normalised recipient)`, lowercase hex, stored as `"hmac-sha256:<hex>"`. Normalise: email → trim + lowercase; phone → trim, keep `+` and digits only.
- Display form: phone → `"***" + last 4 digits`; email → `maskEmail` from `src/lib/providers/email/sendMailCore.ts` (`a***@domain`). Move `maskEmail` to a shared module if needed; do not duplicate it.
- Masked recipient shape: `{ "hash": "hmac-sha256:…", "last4": "***1234" }` for a phone, `{ "hash": "…", "masked": "a***@x.in" }` for an email. `payload.to` keeps its outer shape: v1 `{email?, phone?}` → each value replaced by its masked object; legacy string → one masked object; legacy array → array of masked objects.
- Applies to every send, redacted or not. Redacted sends keep no job copy already; they now also keep no full `to`.
- `delivery_attempt.job` becomes NULL when the attempt reaches a terminal status (rank 4: delivered, bounced, failed, expired) and also on `sent` / `accepted_by_provider` (no recovery path re-sends a sent attempt). Recovery reads job copies of open attempts only and must keep working.
- Stored `error` text: every recipient string of the job is replaced by its display form before `capError`.
- Sweep: on boot (after recovery) and every `PARTITION_MAINTENANCE_INTERVAL_MS` tick. Keyset batches of 500, `FOR UPDATE SKIP LOCKED`, own transaction per batch, `SET LOCAL statement_timeout = '60s'`. Masks `payload.to` where it is not already masked (any event, ended or not, since the payload is not needed for sending) and nulls `job` on attempts with `status_rank >= 2`. Errors logged via `describeDbError` only; never fails boot.
- Table change: no DDL. The PR fills `## Table change` (payload/job content change, personal-data class of `payload.to` goes from direct identifier to pseudonymous).
- Logs and error bodies never carry a recipient or the key.
- Commits: one-line Conventional Commits, no AI attribution.

## Review Focus

1. A crash between accept and the first worker stamp still recovers the send (job copy of an open attempt keeps the full recipient).
2. A DLQ replay of a failed job still sends to the right address (it uses the Redis DLQ entry, not Postgres) and its new attempt row is masked too.
3. The same recipient always gets the same hash (normalisation), so a support lookup by hash works across sends; a different key gives a different hash.
4. The sweep is idempotent: a second run changes nothing; an already-masked payload is never hashed again (hash of a hash).
5. A provider error such as `invalid number +919812345678` is stored as `invalid number ***5678`.

---

### Task 1: Mask recipients on every delivery record

**Files:**
- Create: `src/lib/audit/recipient.ts` (hash, display form, `maskRecipients(to)`, `isMasked(value)`, `scrubRecipients(text, recipients)`)
- Create: `src/lib/audit/scrub.ts` (`scrubEndedRecords()` sweep)
- Modify: `src/lib/audit/redact.ts` (`toAcceptedRecord`: payload `to` masked)
- Modify: `src/lib/audit/store.ts` (`upsertAttempt`: `job = NULL` on rank ≥ 2 in both insert and update branches; error scrubbed)
- Modify: `src/lib/boot-config.ts` (`NS_RECIPIENT_HASH_KEY`), `src/server.ts` (sweep after recovery and on the maintenance interval)
- Modify: `example.env`, `README.md` env table, `CLAUDE.md` (Persistence: what is stored, the sweep, the env)
- Test: `src/lib/audit/__tests__/recipient.test.ts`, `src/lib/audit/__tests__/redact.test.ts`, `src/lib/audit/__tests__/store.test.ts` (or the existing store tests), an integration test for the sweep and for job nulling against real Postgres (`*.integration.test.ts`)

**Interfaces:**
- Produces: `maskRecipient(value: string): MaskedRecipient`, `maskRecipients(to: unknown): unknown`, `isMaskedRecipient(v: unknown): boolean`, `scrubRecipientText(text: string, recipients: string[]): string`, `scrubEndedRecords(): Promise<{ events: number; attempts: number }>`.

- [ ] **Step 1: Write failing unit tests** for `recipient.ts`: phone `+919812345678` → `{hash: 'hmac-sha256:<64 hex>', last4: '***5678'}`; `' A@X.in '` and `'a@x.in'` give the same hash; a different key gives a different hash; `maskRecipients({email, phone})`, string and array shapes; `maskRecipients` on an already-masked value returns it unchanged; `scrubRecipientText` replaces each recipient.
- [ ] **Step 2: Run** `pnpm test -- recipient` → FAIL (module missing).
- [ ] **Step 3: Implement `recipient.ts`**; key read once from `NS_RECIPIENT_HASH_KEY` (a test seam to set it).
- [ ] **Step 4: Failing tests for `toAcceptedRecord`** (payload `to` masked for v1, legacy string, legacy array, redacted and not) and for `upsertAttempt` (SQL sets `job` NULL for rank ≥ 2; error text scrubbed). Watch them fail, implement, pass.
- [ ] **Step 5: Boot config**: failing test that a missing or 31-char key fails `validateBootConfig`; implement; pass.
- [ ] **Step 6: Sweep**: integration test seeds old-format rows (full `to` in payload, job copy on a `failed` attempt, job copy on a `queued` attempt), runs `scrubEndedRecords()` twice: first run masks the payload, nulls the failed attempt's job, keeps the queued one; second run changes nothing. Implement, wire into `server.ts`, pass. If integration tests cannot run locally, say so in the report.
- [ ] **Step 7: Run** `pnpm build`, `pnpm test`, `pnpm test:integration` (if available), `pnpm spec:dump` (expect no diff). Update docs.
- [ ] **Step 8: Commit** `feat: keep only a keyed hash and last 4 of the recipient on delivery records`
