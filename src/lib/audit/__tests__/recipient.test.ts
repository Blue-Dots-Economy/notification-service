import { afterEach, describe, expect, it } from 'vitest';
import {
  isMaskedRecipient,
  maskRecipient,
  maskRecipients,
  recipientHashKey,
  scrubRecipientText,
  setRecipientHashKeyForTests,
} from '../recipient';

const HASH = /^hmac-sha256:[0-9a-f]{64}$/;

afterEach(() => setRecipientHashKeyForTests(undefined));

describe('maskRecipient', () => {
  it('keeps a keyed hash and the last 4 digits of a phone', () => {
    const m = maskRecipient('+919812345678');
    expect(m).toEqual({ hash: expect.stringMatching(HASH), last4: '***5678' });
  });

  it('keeps a keyed hash and the masked form of an email', () => {
    expect(maskRecipient('asha@example.in')).toEqual({ hash: expect.stringMatching(HASH), masked: 'a***@example.in' });
  });

  it('normalises before hashing, so the same recipient always gets the same hash', () => {
    expect(maskRecipient(' A@X.in ').hash).toBe(maskRecipient('a@x.in').hash);
    expect(maskRecipient(' +91 98123-45678 ').hash).toBe(maskRecipient('+919812345678').hash);
  });

  it('a different key gives a different hash', () => {
    const before = maskRecipient('+919812345678').hash;
    setRecipientHashKeyForTests('k'.repeat(40));
    expect(maskRecipient('+919812345678').hash).not.toBe(before);
  });

  it('never returns the recipient itself', () => {
    expect(JSON.stringify(maskRecipient('+919812345678'))).not.toContain('9812345678');
    expect(JSON.stringify(maskRecipient('asha@example.in'))).not.toContain('asha');
  });
});

describe('maskRecipients', () => {
  it('keeps the outer shape: v1 object, legacy string and legacy array', () => {
    const phone = maskRecipient('+919812345678');
    const email = maskRecipient('a@x.in');
    expect(maskRecipients({ email: 'a@x.in', phone: '+919812345678' })).toEqual({ email, phone });
    expect(maskRecipients('+919812345678')).toEqual(phone);
    expect(maskRecipients(['a@x.in', '+919812345678'])).toEqual([email, phone]);
  });

  it('returns an already-masked value unchanged (never a hash of a hash)', () => {
    const once = maskRecipients({ email: 'a@x.in', phone: '+919812345678' });
    expect(maskRecipients(once)).toEqual(once);
    const single = maskRecipients('+919812345678');
    expect(maskRecipients(single)).toEqual(single);
    const list = maskRecipients(['a@x.in']);
    expect(maskRecipients(list)).toEqual(list);
  });

  it('leaves absent values alone', () => {
    expect(maskRecipients(undefined)).toBeUndefined();
    expect(maskRecipients(null)).toBeNull();
    expect(maskRecipients({ email: 'a@x.in', phone: null })).toEqual({ email: maskRecipient('a@x.in'), phone: null });
  });
});

describe('isMaskedRecipient', () => {
  it('recognises masked objects only', () => {
    expect(isMaskedRecipient(maskRecipient('+919812345678'))).toBe(true);
    expect(isMaskedRecipient(maskRecipient('a@x.in'))).toBe(true);
    expect(isMaskedRecipient('+919812345678')).toBe(false);
    expect(isMaskedRecipient({ hash: 'x' })).toBe(false);
    expect(isMaskedRecipient(null)).toBe(false);
  });
});

describe('scrubRecipientText', () => {
  it('replaces each recipient with its display form', () => {
    expect(scrubRecipientText('invalid number +919812345678', ['+919812345678'])).toBe('invalid number ***5678');
    expect(scrubRecipientText('550 asha@example.in rejected; cc b@y.in', ['asha@example.in', 'b@y.in'])).toBe(
      '550 a***@example.in rejected; cc b***@y.in',
    );
  });

  it('also replaces a phone written without its plus sign', () => {
    expect(scrubRecipientText('number 919812345678 is barred', ['+919812345678'])).toBe('number ***5678 is barred');
  });

  it('leaves text without recipients unchanged', () => {
    expect(scrubRecipientText('timeout', ['+919812345678'])).toBe('timeout');
    expect(scrubRecipientText('timeout', [])).toBe('timeout');
  });
});

describe('maskRecipients — nested shapes match the sweep selection', () => {
  it('masks a plain object inside an array', () => {
    expect(maskRecipients([{ email: 'a@x.in' }, '+919812345678'])).toEqual([
      { email: maskRecipient('a@x.in') },
      maskRecipient('+919812345678'),
    ]);
  });

  it('masks an array inside an object', () => {
    expect(maskRecipients({ email: ['a@x.in', 'b@x.in'] })).toEqual({ email: [maskRecipient('a@x.in'), maskRecipient('b@x.in')] });
  });

  it('is idempotent on both', () => {
    for (const to of [[{ email: 'a@x.in' }], { email: ['a@x.in'] }]) {
      const once = maskRecipients(to);
      expect(maskRecipients(once)).toEqual(once);
    }
  });
});

describe('recipientHashKey', () => {
  it('refuses a missing or short key without echoing it', () => {
    expect(() => recipientHashKey({})).toThrow(/NS_RECIPIENT_HASH_KEY/);
    expect(() => recipientHashKey({ NS_RECIPIENT_HASH_KEY: 's'.repeat(31) })).toThrow(/at least 32/);
    const short = { NS_RECIPIENT_HASH_KEY: 'secret-value-short' };
    expect(() => recipientHashKey(short)).toThrow(/at least 32/);
    expect(() => recipientHashKey(short)).not.toThrow(/secret-value-short/);
    expect(recipientHashKey({ NS_RECIPIENT_HASH_KEY: 's'.repeat(32) })).toBe('s'.repeat(32));
  });
});
