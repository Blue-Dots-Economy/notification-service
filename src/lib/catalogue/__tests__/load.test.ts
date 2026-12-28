import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

// The providers registry auto-discovers built providers; loading a file needs none.
vi.mock('../../providers', () => ({ providers: {} }));

import { CatalogueError, loadCatalogueFiles, seedFilePaths } from '../seed';

let dir: string;
beforeAll(async () => { dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ns-catalogue-')); });
afterAll(async () => { await fs.rm(dir, { recursive: true, force: true }); });

async function write(name: string, content: unknown): Promise<string> {
  const p = path.join(dir, name);
  await fs.writeFile(p, typeof content === 'string' ? content : JSON.stringify(content));
  return p;
}

/** The CatalogueError a load fails with. */
async function failure(paths: string[]): Promise<CatalogueError> {
  const err = await loadCatalogueFiles(paths).then(() => undefined, (e: unknown) => e);
  expect(err).toBeInstanceOf(CatalogueError);
  return err as CatalogueError;
}

const valid = {
  version: 'v1',
  templates: [{ channel: 'email', template_key: 'item.paused', subject: 'Paused', body_html: '<p>Hi {{name}}</p>', variables: [{ name: 'name' }] }],
  policies: [{ domain: 'seeker', event_type: 'item.paused', mode: 'first_available', channels: [{ channel: 'email', template_key: 'item.paused' }] }],
};
const other = {
  version: 'agg-1',
  templates: [{ channel: 'email', template_key: 'aggregator.invite', subject: 'Invite', body_html: '<p>Hi</p>' }],
  policies: [{ event_type: 'aggregator.invite', mode: 'first_available', channels: [{ channel: 'email', template_key: 'aggregator.invite' }] }],
};

describe('seedFilePaths', () => {
  it('reads a single path', () => {
    expect(seedFilePaths('/app/seed/ns-catalogue.json')).toEqual(['/app/seed/ns-catalogue.json']);
    expect(seedFilePaths('  /app/seed/ns-catalogue.json  ')).toEqual(['/app/seed/ns-catalogue.json']);
  });

  it('splits on commas, trims and ignores empty entries', () => {
    expect(seedFilePaths(' /a.json , /b.json,, ,/c.json, ')).toEqual(['/a.json', '/b.json', '/c.json']);
  });

  it('is empty when unset or blank', () => {
    expect(seedFilePaths(undefined)).toEqual([]);
    expect(seedFilePaths('')).toEqual([]);
    expect(seedFilePaths(' , ,')).toEqual([]);
  });
});

describe('loadCatalogueFiles', () => {
  it('returns nothing for no paths', async () => {
    expect(await loadCatalogueFiles([])).toEqual([]);
  });

  it('returns the parsed catalogue for one valid file', async () => {
    const p = await write('valid.json', valid);
    const [loaded, ...rest] = await loadCatalogueFiles([p]);
    expect(rest).toHaveLength(0);
    expect(loaded?.path).toBe(p);
    const c = loaded?.catalogue;
    expect(c?.version).toBe('v1');
    expect(c?.templates).toHaveLength(1);
    expect(c?.policies).toHaveLength(1);
  });

  it('returns every catalogue in list order', async () => {
    const cs = await loadCatalogueFiles([await write('a.json', valid), await write('b.json', other)]);
    expect(cs.map((c) => c.catalogue.version)).toEqual(['v1', 'agg-1']);
  });

  it('fails on a missing file, naming the path', async () => {
    const p = path.join(dir, 'missing.json');
    const err = await failure([await write('ok.json', valid), p]);
    expect(err.message).toBe(`catalogue file ${p} cannot be read (ENOENT)`);
  });

  it('fails on a file over 1 MiB', async () => {
    const p = await write('big.json', { ...valid, pad: 'x'.repeat(1024 * 1024) });
    expect((await failure([p])).message).toMatch(new RegExp(`^catalogue file ${p} is too large`));
  });

  it('fails on a file that is not JSON, without quoting it', async () => {
    const p = await write('bad.json', '{ secret-body-text');
    const err = await failure([p]);
    expect(err.message).toBe(`catalogue file ${p} is not valid JSON`);
    expect(err.message).not.toContain('secret-body-text');
  });

  it('fails on an invalid entry, naming the file and path and not the value', async () => {
    const p = await write('invalid.json', { ...valid, templates: [{ ...valid.templates[0], template_key: 'Not A Slug SECRETVALUE' }] });
    const err = await failure([await write('ok2.json', other), p]);
    expect(err.message).toContain(p);
    expect(err.message).toContain('templates.0.template_key');
    expect(err.message).not.toContain('SECRETVALUE');
  });

  it('fails on a duplicate inside one file', async () => {
    const p = await write('dup.json', { ...valid, templates: [valid.templates[0], valid.templates[0]] });
    expect((await failure([p])).message).toContain('duplicate template at templates.1');
  });

  it('fails on a template key in two files, naming both files and the index only', async () => {
    const a = await write('ta.json', valid);
    const b = await write('tb.json', { ...other, templates: [...other.templates, { ...valid.templates[0], subject: 'SECRETSUBJECT' }] });
    const err = await failure([a, b]);
    expect(err.message).toBe(`catalogue file ${b} repeats an entry from ${a} at templates.1`);
  });

  it('keys templates by channel, key, locale and provider', async () => {
    const a = await write('ka.json', { ...valid, policies: [] });
    const b = await write('kb.json', { version: 'v2', templates: [{ ...valid.templates[0], locale: 'hi' }, { ...valid.templates[0], provider: 'smtp' }] });
    expect(await loadCatalogueFiles([a, b])).toHaveLength(2);
  });

  it('fails on a policy key in two files', async () => {
    const a = await write('pa.json', valid);
    const b = await write('pb.json', { version: 'v2', policies: [{ ...valid.policies[0], mode: 'all' }] });
    expect((await failure([a, b])).message).toBe(`catalogue file ${b} repeats an entry from ${a} at policies.0`);
  });

  it('keys policies by domain and event type', async () => {
    const a = await write('qa.json', valid);
    const b = await write('qb.json', { version: 'v2', policies: [{ ...valid.policies[0], domain: null }] });
    expect(await loadCatalogueFiles([a, b])).toHaveLength(2);
  });
});
