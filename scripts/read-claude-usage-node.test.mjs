import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { mkdtemp, mkdir, writeFile, appendFile, readFile, stat, rm, utimes } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { fileSymlinkOrSkip } from './test-file-symlink.mjs';
import {
  collectClaudeUsage,
  MAX_FILES,
  MAX_LINES,
  MAX_LINE_BYTES,
  MAX_TOTAL_BYTES,
  CACHE_VERSION,
} from './read-claude-usage.mjs';
import { buildFixtures } from './fixtures/read-claude-usage/build.mjs';

const fixtures = fileURLToPath(new URL('./fixtures/read-claude-usage/', import.meta.url));
const event = (id, requestId, usage, { timestamp = '2026-09-25T04:30:00Z', model = 'claude-sonnet-4-20250514', type = 'assistant' } = {}) =>
  JSON.stringify({ type, timestamp, requestId, message: { role: 'assistant', id, model, usage, content: 'PRIVATE' } }) + '\n';
const usage = (input_tokens, cache_read_input_tokens, cache_creation_input_tokens, output_tokens) => ({
  input_tokens,
  cache_read_input_tokens,
  cache_creation_input_tokens,
  output_tokens,
});
async function read(root, options) {
  const data = await collectClaudeUsage(root, options);
  for (const day of data.days ?? []) {
    assert.equal(day.hours.length, 24);
    assert.ok(day.hours.every((value) => Number.isSafeInteger(value) && value >= 0));
    assert.equal(day.hours.reduce((total, value) => total + value, 0), day.totalTokens);
    for (const model of day.models) assert.equal(Object.hasOwn(model, 'hours'), false);
  }
  return data;
}
async function fixture(action) {
  const root = await mkdtemp(path.join(tmpdir(), 'observatory-claude-'));
  try {
    await action(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
async function log(root, name, body) {
  const file = path.join(root, 'projects', 'a', name);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, body);
  return file;
}

test('keeps the deliberate history caps and the 4 MiB line cap', () => {
  assert.equal(MAX_TOTAL_BYTES, 2 * 1024 * 1024 * 1024);
  assert.equal(MAX_FILES, 50_000);
  assert.equal(MAX_LINES, 3_000_000);
  assert.equal(MAX_LINE_BYTES, 4 * 1024 * 1024);
});
test('reads a synthetic history larger than the old 128 MiB cap completely', async () =>
  fixture(async (root) => {
    const line = Buffer.from(JSON.stringify({ type: 'user', pad: 'x'.repeat(1024 * 1024 - 25) }) + '\n');
    assert.equal(line.length, 1024 * 1024);
    const file = await log(root, 'large.jsonl', '');
    for (let index = 0; index < 130; index++) await appendFile(file, line);
    await appendFile(file, event('m1', 'r1', usage(1, 2, 3, 4)));
    assert.ok((await stat(file)).size > 128 * 1024 * 1024);
    const data = await read(root);
    assert.equal(data.status, 'ok');
    assert.equal(data.days.reduce((total, day) => total + day.requestCount, 0), 1);
  }));
for (const limit of ['MAX_TOTAL_BYTES', 'MAX_FILES', 'MAX_LINES']) {
  test(`${limit} accepts histories below and at its cap and fails closed above it`, async () =>
    fixture(async (root) => {
      const valid = event('m1', 'r1', usage(1, 2, 3, 4));
      const cap = limit === 'MAX_TOTAL_BYTES' ? Buffer.byteLength(valid) + 1 : 2;
      for (const offset of [-1, 0, 1]) {
        if (limit === 'MAX_FILES') {
          await log(root, `${offset + 1}.jsonl`, offset === -1 ? valid : '{}\n');
        } else {
          await log(root, 'one.jsonl', valid + '\n'.repeat(offset + 1));
        }
        const data = await read(root, { limits: { [limit]: cap } });
        if (offset === 1) assert.deepEqual(data, { provider: 'claude-code', status: 'unavailable' });
        else {
          assert.equal(data.status, 'ok');
          assert.equal(data.days[0].requestCount, 1);
        }
      }
    }));
}

test('keeps the final monotone streamed snapshot and separately counts cache categories', async () =>
  fixture(async (root) => {
    await log(root, 'one.jsonl', event('m1', 'r1', usage(1, 0, 0, 2)) + event('m1', 'r1', usage(4, 8, 16, 1093)));
    const data = await read(root);
    assert.equal(data.status, 'ok');
    assert.deepEqual(data.days[0].models[0], {
      model: 'claude-sonnet-4-20250514',
      inputTokens: 4,
      cacheReadTokens: 8,
      cacheCreationTokens: 16,
      outputTokens: 1093,
      totalTokens: 1121,
      requestCount: 1,
    });
  }));
test('requires Claude assistant envelopes, rejects malformed nonblank lines, and assigns midnight streams to their first day', async () =>
  fixture(async (root) => {
    await log(root, 'one.jsonl', event('m1', 'r1', usage(1, 0, 0, 2), { type: 'system' }));
    assert.equal((await read(root)).status, 'unavailable');
    await rm(path.join(root, 'projects'), { recursive: true });
    await log(root, 'one.jsonl', '{bad json}\n');
    assert.equal((await read(root)).status, 'unavailable');
    await rm(path.join(root, 'projects'), { recursive: true });
    await log(
      root,
      'one.jsonl',
      event('m1', 'r1', usage(1, 0, 0, 2), { timestamp: '2026-09-25T03:59:59Z' }) +
        event('m1', 'r1', usage(2, 0, 0, 3), { timestamp: '2026-09-25T04:00:01Z' }),
    );
    const data = await read(root);
    assert.equal(data.days.length, 1);
    assert.equal(data.days[0].date, '2026-09-24');
    assert.equal(data.days[0].hours[23], 5);
    assert.equal(data.days[0].requestCount, 1);
  }));
test('hour boundary streams use the earliest instant across timestamp offsets and file order', async () =>
  fixture(async (root) => {
    for (const earlier of [usage(1, 0, 0, 2), usage(4, 0, 0, 8)]) {
      await log(root, 'a-later.jsonl', event('m1', 'r1', usage(4, 0, 0, 8), { timestamp: '2026-09-25T01:00:01-04:00' }));
      await log(root, 'z-earlier.jsonl', event('m1', 'r1', earlier, { timestamp: '2026-09-25T04:59:59Z' }));
      const data = await read(root);
      const day = data.days[0];
      assert.equal(data.days.length, 1);
      assert.equal(day.date, '2026-09-25');
      assert.equal(day.requestCount, 1);
      assert.deepEqual(day.hours, [12, ...Array(23).fill(0)]);
    }
  }));
test('repeated daylight saving hours compare instants and share the same bucket', async () =>
  fixture(async (root) => {
    await log(
      root,
      'one.jsonl',
      event('m1', 'r1', usage(1, 0, 0, 2), { timestamp: '2026-11-01T01:59:00-04:00' }) +
        event('m1', 'r1', usage(4, 0, 0, 8), { timestamp: '2026-11-01T01:01:00-05:00' }) +
        event('m2', 'r2', usage(2, 0, 0, 3), { timestamp: '2026-11-01T01:30:00-05:00' }),
    );
    const day = (await read(root)).days[0];
    assert.equal(day.hours[1], 17);
    assert.equal(day.requestCount, 2);
  }));
test('withholds when an assistant envelope lacks numeric usage while non-assistant events stay out of scope', async () =>
  fixture(async (root) => {
    const missing = JSON.stringify({ type: 'assistant', timestamp: '2026-09-25T04:30:00Z', requestId: 'r2', message: { role: 'assistant', id: 'm2' } }) + '\n';
    const ignored = JSON.stringify({ type: 'system', message: { role: 'assistant', id: 'm3' } }) + '\n';
    await log(root, 'one.jsonl', event('m1', 'r1', usage(1, 0, 0, 2)) + ignored + missing);
    assert.equal((await read(root)).status, 'unavailable');
  }));
test('excludes recognized zero-usage client API errors without counting a request', async () =>
  fixture(async (root) => {
    const client = JSON.parse(event('client-error', undefined, usage(0, 0, 0, 0), { model: '<synthetic>' }));
    client.isApiErrorMessage = true;
    const valid = event('m1', 'r1', usage(1, 2, 3, 4));
    await log(root, 'one.jsonl', valid + JSON.stringify(client) + '\n');
    const data = await read(root);
    assert.equal(data.status, 'ok');
    assert.equal(data.days[0].totalTokens, 10);
    assert.equal(data.days[0].requestCount, 1);
    assert.equal(data.days[0].models.length, 1);
    await log(root, 'one.jsonl', JSON.stringify(client) + '\n');
    assert.equal((await read(root)).status, 'unavailable');
  }));
test('client error recognition does not excuse uncertain usage or malformed envelopes', async () =>
  fixture(async (root) => {
    const client = JSON.parse(event('client-error', undefined, usage(0, 0, 0, 0), { model: '<synthetic>' }));
    client.isApiErrorMessage = true;
    const changes = [
      (value) => {
        value.isApiErrorMessage = false;
        value.message.usage.output_tokens = 1;
      },
      (value) => {
        value.isApiErrorMessage = 1;
      },
      (value) => {
        value.message.model = '<other>';
      },
      (value) => {
        value.message.model = 'claude-sonnet-4-20250514';
      },
      (value) => {
        value.message.usage.output_tokens = 1;
      },
      (value) => {
        value.message.usage.input_tokens = -1;
      },
      (value) => {
        value.message.usage.output_tokens = false;
      },
      (value) => {
        value.message.usage.cache_read_input_tokens = 'many';
      },
      (value) => {
        delete value.message.id;
      },
      (value) => {
        value.timestamp = 'invalid';
      },
      (value) => {
        value.message.role = 'user';
      },
    ];
    for (const change of changes) {
      const altered = structuredClone(client);
      change(altered);
      await log(root, 'one.jsonl', event('m1', 'r1', usage(1, 2, 3, 4)) + JSON.stringify(altered) + '\n');
      assert.equal((await read(root)).status, 'unavailable');
    }
  }));
test('excludes zero-usage client placeholders that carry no request identity', async () =>
  fixture(async (root) => {
    const placeholder = JSON.parse(event('client-placeholder', undefined, usage(0, 0, 0, 0), { model: '<synthetic>' }));
    placeholder.isApiErrorMessage = false;
    await log(root, 'one.jsonl', event('m1', 'r1', usage(1, 2, 3, 4)) + JSON.stringify(placeholder) + '\n');
    const data = await read(root);
    assert.equal(data.status, 'ok');
    assert.equal(data.days[0].totalTokens, 10);
    assert.equal(data.days[0].requestCount, 1);
    const unflagged = structuredClone(placeholder);
    delete unflagged.isApiErrorMessage;
    await log(root, 'one.jsonl', event('m1', 'r1', usage(1, 2, 3, 4)) + JSON.stringify(unflagged) + '\n');
    assert.equal((await read(root)).status, 'unavailable');
  }));
test('other assistant records retain normal request and usage accounting', async () =>
  fixture(async (root) => {
    for (const [model, flag, output] of [
      ['<synthetic>', true, 3],
      ['<synthetic>', false, 0],
      ['<synthetic>', 1, 0],
      ['claude-sonnet-4-20250514', true, 0],
    ]) {
      const record = JSON.parse(event('m1', 'r1', usage(0, 0, 0, output), { model }));
      record.isApiErrorMessage = flag;
      await log(root, 'one.jsonl', JSON.stringify(record) + '\n');
      const data = await read(root);
      assert.equal(data.status, 'ok');
      assert.equal(data.days[0].totalTokens, output);
      assert.equal(data.days[0].requestCount, 1);
    }
  }));
test('uses the earliest date when file order places an older lower snapshot last', async () =>
  fixture(async (root) => {
    await log(root, 'a-later.jsonl', event('m1', 'r1', usage(4, 0, 0, 8), { timestamp: '2026-09-25T04:30:00Z' }));
    await log(root, 'z-earlier.jsonl', event('m1', 'r1', usage(1, 0, 0, 2), { timestamp: '2026-09-25T03:30:00Z' }));
    const data = await read(root);
    assert.equal(data.status, 'ok');
    assert.equal(data.days[0].date, '2026-09-24');
    assert.equal(data.days[0].totalTokens, 12);
  }));
test('deduplicates copied logs, keeps separate identities, and retains old dates', async () =>
  fixture(async (root) => {
    const first = event('m1', 'r1', usage(1, 2, 3, 4), { timestamp: '2024-01-01T03:00:00Z' });
    await log(root, 'one.jsonl', first + event('m2', 'r2', usage(5, 0, 0, 6), { timestamp: '2024-01-01T03:00:00Z' }));
    await log(root, 'nested/copy.jsonl', first);
    const data = await read(root);
    assert.equal(data.days.length, 1);
    assert.equal(data.days[0].requestCount, 2);
    assert.equal(data.days[0].totalTokens, 21);
    assert.equal(data.days[0].date, '2023-12-31');
  }));
test('fails closed for absent assistant usage, malformed identity and invalid counters', async () =>
  fixture(async (root) => {
    const fresh = () => rm(path.join(root, 'projects'), { recursive: true });
    await log(root, 'empty.jsonl', '{}\n');
    assert.equal((await read(root)).status, 'unavailable');
    await log(root, 'bad.jsonl', event('m', '', usage(1, 0, 0, 1)));
    assert.equal((await read(root)).status, 'unavailable');
    await fresh();
    await log(root, 'bad.jsonl', event('m', 'r', usage(-1, 0, 0, 1)));
    assert.equal((await read(root)).status, 'unavailable');
    await fresh();
    await log(root, 'bad.jsonl', event('m', 'r', usage(2 ** 53, 0, 0, 1)));
    assert.equal((await read(root)).status, 'unavailable');
  }));
test('reports missing projects as not-found', async () =>
  fixture(async (root) => {
    assert.equal((await read(root)).status, 'not-found');
  }));
test('refuses file symlink logs without leaking content', async (t) =>
  fixture(async (root) => {
    const outside = path.join(root, 'outside.jsonl');
    await writeFile(outside, event('m', 'r', usage(1, 0, 0, 1)));
    const linked = path.join(root, 'projects', 'a', 'linked.jsonl');
    await mkdir(path.dirname(linked), { recursive: true });
    if (!(await fileSymlinkOrSkip(t, outside, linked))) return;
    const output = JSON.stringify(await read(root));
    assert.equal(JSON.parse(output).status, 'unavailable');
    assert.ok(!output.includes('PRIVATE'));
    assert.ok(!output.includes('outside'));
  }));
test('reports a missing root as unavailable', async () =>
  assert.equal((await read('/definitely-not-an-observatory-claude-root')).status, 'unavailable'));
test('withholds the entire report when project enumeration is unreadable or disappears', async () =>
  fixture(async (root) => {
    await log(root, 'visible.jsonl', event('m1', 'r1', usage(1, 2, 3, 4)));
    await log(root, 'restricted/hidden.jsonl', event('m2', 'r2', usage(2, 4, 6, 8)));
    assert.equal((await read(root)).days[0].totalTokens, 30);
    const projects = path.join(fs.realpathSync(root), 'projects');
    const readdir = fs.promises.readdir;
    const results = [];
    for (const [blocked, code] of [
      [path.join(projects, 'a', 'restricted'), 'EACCES'],
      [projects, 'EACCES'],
      [path.join(projects, 'a', 'restricted'), 'ENOENT'],
    ]) {
      const denied = mock.method(fs.promises, 'readdir', (folder, ...rest) => {
        if (path.resolve(folder) === blocked) return Promise.reject(Object.assign(Error('Synthetic enumeration failure'), { code }));
        return readdir(folder, ...rest);
      });
      try {
        results.push(await collectClaudeUsage(root));
      } finally {
        denied.mock.restore();
      }
    }
    assert.deepEqual(results, Array(3).fill({ provider: 'claude-code', status: 'unavailable' }));
  }));

test('matches the recorded Python output for every synthetic fixture', async () => {
  const folder = await mkdtemp(path.join(tmpdir(), 'observatory-claude-fixtures-'));
  try {
    const built = await buildFixtures(folder);
    assert.ok(built.length >= 14);
    for (const name of built) {
      const expected = JSON.parse(await readFile(path.join(fixtures, `expected-${name}.json`), 'utf8'));
      assert.deepEqual(await read(path.join(folder, name)), expected, name);
    }
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});
async function withCache(action) {
  const cache = await mkdtemp(path.join(tmpdir(), 'observatory-claude-cache-'));
  try {
    await action(cache);
  } finally {
    await rm(cache, { recursive: true, force: true });
  }
}
const cacheText = (cache) => readFile(path.join(cache, 'claude-usage.json'), 'utf8');

test('gives the recorded output for every fixture with a cold and a warm cache', async () => {
  const folder = await mkdtemp(path.join(tmpdir(), 'observatory-claude-fixtures-'));
  try {
    for (const name of await buildFixtures(folder)) {
      const expected = JSON.parse(await readFile(path.join(fixtures, `expected-${name}.json`), 'utf8'));
      await withCache(async (cache) => {
        assert.deepEqual(await read(path.join(folder, name), { cacheDirectory: cache }), expected, `${name} cold`);
        assert.deepEqual(await read(path.join(folder, name), { cacheDirectory: cache }), expected, `${name} warm`);
      });
    }
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});

test('the cache holds no prompts, message identities or folder names, and is reused when nothing changed', async () =>
  fixture(async (root) =>
    withCache(async (cache) => {
      await log(root, 'secret-project-name.jsonl', event('msg-PLANTED', 'req-PLANTED', usage(1, 2, 3, 4), { model: 'PLANTED model text' }));
      await read(root, { cacheDirectory: cache });
      const text = await cacheText(cache);
      for (const secret of ['PRIVATE', 'PLANTED', 'secret-project-name', root]) assert.ok(!text.includes(secret), secret);
      assert.equal(JSON.parse(text).version, CACHE_VERSION);
      const opened = mock.method(fs.promises, 'open');
      try {
        assert.equal((await read(root, { cacheDirectory: cache })).days[0].totalTokens, 10);
        assert.equal(opened.mock.callCount(), 0, 'no log is opened on a warm run');
      } finally {
        opened.mock.restore();
      }
    })));

test('the cache still holds after a restart gives the disk a new device number', async () =>
  fixture(async (root) =>
    withCache(async (cache) => {
      await log(root, 'one.jsonl', event('m1', 'r1', usage(1, 2, 3, 4)));
      assert.equal((await read(root, { cacheDirectory: cache })).days[0].totalTokens, 10);
      // macOS numbers its volumes as it mounts them, so the same unchanged file can report another device after a restart.
      const stat = fs.promises.stat;
      const renumbered = mock.method(fs.promises, 'stat', async (...args) => {
        const info = await stat(...args);
        info.dev = typeof info.dev === 'bigint' ? info.dev + 2n : info.dev + 2;
        return info;
      });
      const opened = mock.method(fs.promises, 'open');
      try {
        assert.equal((await read(root, { cacheDirectory: cache })).days[0].totalTokens, 10);
        assert.equal(opened.mock.callCount(), 0, 'no log is reread');
      } finally {
        opened.mock.restore();
        renumbered.mock.restore();
      }
    })));

test('a changed log is reread and a deleted log drops out', async () =>
  fixture(async (root) =>
    withCache(async (cache) => {
      const first = await log(root, 'one.jsonl', event('m1', 'r1', usage(1, 0, 0, 1)));
      const second = await log(root, 'two.jsonl', event('m2', 'r2', usage(10, 0, 0, 10)));
      assert.equal((await read(root, { cacheDirectory: cache })).days[0].totalTokens, 22);
      await appendFile(first, event('m1', 'r1', usage(5, 0, 0, 5)));
      assert.equal((await read(root, { cacheDirectory: cache })).days[0].totalTokens, 30);
      await writeFile(second, event('m2', 'r2', usage(20, 0, 0, 20)));
      await utimes(second, new Date(), new Date(Date.now() + 5000));
      assert.equal((await read(root, { cacheDirectory: cache })).days[0].totalTokens, 50);
      await rm(second);
      assert.equal((await read(root, { cacheDirectory: cache })).days[0].totalTokens, 10);
    })));

test('a corrupt, foreign or outdated cache falls back to a full read', async () =>
  fixture(async (root) =>
    withCache(async (cache) => {
      await log(root, 'one.jsonl', event('m1', 'r1', usage(1, 2, 3, 4)));
      const expected = await read(root);
      await read(root, { cacheDirectory: cache });
      const good = JSON.parse(await cacheText(cache));
      const entry = Object.keys(good.files)[0];
      const broken = [
        '{"version":',
        JSON.stringify({ ...good, version: CACHE_VERSION + 1 }),
        JSON.stringify({ ...good, root: 'f'.repeat(32) }),
        JSON.stringify({ ...good, files: { [entry]: { ...good.files[entry], records: [['x', '1', null, 1, 2, 3, 4]] } } }),
        JSON.stringify({ ...good, files: { [entry]: { ...good.files[entry], records: good.files[entry].records.map((row) => [row[0], '9'.repeat(25), ...row.slice(2)]) } } }),
        JSON.stringify({ ...good, files: { [entry]: { ...good.files[entry], records: good.files[entry].records.map((row) => [row[0], row[1], 'Not a model', ...row.slice(3)]) } } }),
        JSON.stringify({ ...good, files: { [entry]: { ...good.files[entry], records: [] } } }).replace('"saw":true', '"saw":"yes"'),
      ];
      for (const text of broken) {
        await writeFile(path.join(cache, 'claude-usage.json'), text);
        assert.deepEqual(await read(root, { cacheDirectory: cache }), expected, text.slice(0, 40));
      }
      await writeFile(path.join(cache, 'claude-usage.json'), JSON.stringify(good));
      assert.deepEqual(await read(root, { cacheDirectory: cache }), expected);
    })));

test('read limits count what one run reads, so a large history with small changes still reads', async () =>
  fixture(async (root) =>
    withCache(async (cache) => {
      const pad = JSON.stringify({ type: 'user', pad: 'x'.repeat(4000) }) + '\n';
      for (let index = 0; index < 20; index++) await log(root, `old-${index}.jsonl`, pad.repeat(5) + event(`m${index}`, `r${index}`, usage(1, 0, 0, 1)));
      const total = 20 * (5 * pad.length + event('m0', 'r0', usage(1, 0, 0, 1)).length);
      const limits = { MAX_TOTAL_BYTES: Math.floor(total / 4), MAX_LINES: 40 };
      assert.equal((await read(root, { limits })).status, 'unavailable');
      assert.equal((await read(root, { cacheDirectory: cache })).status, 'ok');
      const live = await log(root, 'live.jsonl', event('live', 'r-live', usage(7, 0, 0, 7)));
      const data = await read(root, { cacheDirectory: cache, limits });
      assert.equal(data.status, 'ok');
      assert.equal(data.days.reduce((sum, day) => sum + day.totalTokens, 0), 20 * 2 + 14);
      await appendFile(live, pad.repeat(60));
      assert.equal((await read(root, { cacheDirectory: cache, limits })).status, 'unavailable');
    })));

test('refusals still apply to logs the cache already knows', async (t) =>
  fixture(async (root) =>
    withCache(async (cache) => {
      const file = await log(root, 'one.jsonl', event('m1', 'r1', usage(1, 0, 0, 1)));
      assert.equal((await read(root, { cacheDirectory: cache })).status, 'ok');
      const outside = path.join(root, 'outside.jsonl');
      await writeFile(outside, event('m1', 'r1', usage(1, 0, 0, 1)));
      await rm(file);
      if (!(await fileSymlinkOrSkip(t, outside, file))) return;
      assert.equal((await read(root, { cacheDirectory: cache })).status, 'unavailable');
      await rm(file);
      await writeFile(file, event('m1', 'r1', usage(1, 0, 0, 1)) + '{not json}\n');
      assert.equal((await read(root, { cacheDirectory: cache })).status, 'unavailable');
    })));

test('a cache link or folder in place of the cache file is ignored', async () =>
  fixture(async (root) =>
    withCache(async (cache) => {
      await log(root, 'one.jsonl', event('m1', 'r1', usage(1, 2, 3, 4)));
      await mkdir(path.join(cache, 'claude-usage.json'));
      assert.equal((await read(root, { cacheDirectory: cache })).days[0].totalTokens, 10);
    })));

test('a history over one run\'s limits warms the cache over several runs, then matches a full read', async () =>
  fixture(async (root) =>
    withCache(async (cache) => {
      const pad = JSON.stringify({ type: 'user', pad: 'x'.repeat(4000) }) + '\n';
      for (let index = 0; index < 12; index++)
        await log(root, `part-${String(index).padStart(2, '0')}.jsonl`, pad.repeat(4) + event(`m${index}`, `r${index}`, usage(index, 1, 0, 1)));
      const expected = await read(root);
      const limits = { MAX_TOTAL_BYTES: 50_000 };
      const statuses = [];
      for (let run = 0; run < 10 && statuses.at(-1) !== 'ok'; run++) {
        const data = await read(root, { cacheDirectory: cache, limits });
        statuses.push(data.status);
        if (data.status === 'ok') assert.deepEqual(data, expected);
      }
      assert.deepEqual(statuses, ['unavailable', 'unavailable', 'unavailable', 'ok']);
      await log(root, 'huge.jsonl', pad.repeat(20));
      for (let run = 0; run < 3; run++) assert.equal((await read(root, { cacheDirectory: cache, limits })).status, 'unavailable');
    })));
test('a request with no prompt caching may leave out both cache counts, and they read as 0', async () =>
  fixture(async (root) => {
    await log(root, 'one.jsonl', event('m1', 'r1', { input_tokens: 500, output_tokens: 120 }) + event('m2', 'r2', usage(1, 2, 3, 4)));
    const data = await read(root);
    assert.equal(data.status, 'ok');
    assert.equal(data.days[0].totalTokens, 500 + 120 + 10);
    // A cache count that is there but unreadable still withholds the day.
    await log(root, 'two.jsonl', event('m3', 'r3', { input_tokens: 5, cache_read_input_tokens: -1, output_tokens: 1 }));
    assert.equal((await read(root)).status, 'unavailable');
  }));

// A transcript saved compressed as .jsonl.zst.
const zlib = (await import('node:zlib')).default;
const zstd = typeof zlib.zstdCompressSync === 'function';
async function compress(file) {
  await writeFile(`${file}.zst`, zlib.zstdCompressSync(await readFile(file)));
  await rm(file);
}
async function transcripts(root) {
  const skipped = JSON.stringify({ type: 'user', message: { content: 'PRIVATE'.repeat(400) } }) + '\n';
  return [
    await log(root, 'main.jsonl', event('m1', 'r1', usage(10, 20, 30, 1)) + skipped + event('m1', 'r1', usage(10, 20, 30, 5)) + event('m2', 'r2', usage(1, 2, 3, 4), { timestamp: '2026-09-24T12:00:00Z' })),
    await log(root, path.join('main', 'subagents', 'agent-a1.jsonl'), event('m3', 'r3', usage(7, 0, 0, 2), { model: 'claude-opus-5-5' })),
  ];
}
const limits = { MAX_LINE_BYTES: 1000 };

test('a compressed .jsonl.zst transcript reads the same as the plain one, cold and cached', { skip: !zstd && 'this Node has no zstd' }, async () =>
  fixture(async (root) => {
    const files = await transcripts(root);
    const plain = await read(root, { limits });
    assert.equal(plain.status, 'ok');
    for (const file of files) await compress(file);
    assert.deepEqual(await read(root, { limits }), plain);
    const cache = path.join(root, 'cache');
    await mkdir(cache);
    assert.deepEqual(await read(root, { limits, cacheDirectory: cache }), plain);
    assert.deepEqual(await read(root, { limits, cacheDirectory: cache }), plain, 'a warm cache agrees');
    // An assistant line too long to read costs only that line.
    await log(root, 'long.jsonl', event('m9', 'r9', usage(1, 1, 1, 1)).replace('PRIVATE', 'x'.repeat(2000)));
    await compress(path.join(root, 'projects', 'a', 'long.jsonl'));
    assert.deepEqual(await read(root, { limits }), plain);
  }));

test('without zstd in Node a compressed transcript makes Claude Code Unknown, not smaller', { skip: !zstd && 'this Node has no zstd' }, async () =>
  fixture(async (root) => {
    const [file] = await transcripts(root);
    await compress(file);
    const saved = Object.getOwnPropertyDescriptor(zlib, 'createZstdDecompress');
    Object.defineProperty(zlib, 'createZstdDecompress', { ...saved, value: undefined });
    try {
      assert.equal((await read(root, { limits })).status, 'unavailable');
    } finally {
      Object.defineProperty(zlib, 'createZstdDecompress', saved);
    }
  }));

test('a log being written costs only its unfinished last line, and a log that grows while read is read to where it was', async () =>
  fixture(async (root) => {
    const file = await log(root, 'live.jsonl', event('m1', 'r1', usage(1, 0, 0, 2)) + event('m2', 'r2', usage(3, 0, 0, 4)).slice(0, 40));
    let data = await read(root);
    assert.equal(data.status, 'ok');
    assert.equal(data.days[0].totalTokens, 3);
    await writeFile(file, event('m1', 'r1', usage(1, 0, 0, 2)));
    const open = fs.promises.open;
    const opened = mock.method(fs.promises, 'open', async (...args) => {
      const handle = await open(...args);
      fs.appendFileSync(file, event('m2', 'r2', usage(3, 0, 0, 4)) + '{"type":"assis');
      return handle;
    });
    try {
      data = await read(root);
    } finally {
      opened.mock.restore();
    }
    assert.equal(data.status, 'ok');
    assert.equal(data.days[0].totalTokens, 3);
    data = await read(root);
    assert.equal(data.days[0].totalTokens, 10, 'the next run reads what was added');
  }));

test('streamed chunks of one request keep the one with the larger total, whatever order its counts move in', async () =>
  fixture(async (root) => {
    await log(root, 'one.jsonl', event('m1', 'r1', usage(5, 0, 0, 1)) + event('m1', 'r1', usage(1, 2, 0, 9)) + event('m2', 'r2', usage(2, 0, 0, 1)) + event('m2', 'r2', usage(1, 1, 0, 1)));
    const data = await read(root);
    assert.equal(data.status, 'ok');
    assert.equal(data.days[0].requestCount, 2);
    assert.deepEqual([data.days[0].inputTokens, data.days[0].cacheReadTokens, data.days[0].outputTokens], [1 + 2, 2, 9 + 1]);
  }));

test('chunks of one request that name different models keep the larger one, with its model', async () =>
  fixture(async (root) => {
    await log(root, 'one.jsonl', event('m1', 'r1', usage(5, 0, 0, 1)) + event('m1', 'r1', usage(5, 0, 0, 7), { model: 'claude-opus-4-1-20250805' })
      + event('m2', 'r2', usage(2, 0, 0, 1)));
    const data = await read(root);
    assert.equal(data.status, 'ok');
    assert.equal(data.days[0].requestCount, 2);
    assert.equal(data.days[0].totalTokens, 12 + 3);
    assert.deepEqual(data.days[0].models.map((row) => [row.model, row.totalTokens]).sort(), [['claude-opus-4-1-20250805', 12], ['claude-sonnet-4-20250514', 3]]);
  }));

test('an assistant line over the line cap costs only that line', async () =>
  fixture(async (root) => {
    const limits = { MAX_LINE_BYTES: 1000 };
    const long = JSON.stringify({ type: 'assistant', timestamp: '2026-09-25T04:30:00Z', requestId: 'r2',
      message: { role: 'assistant', id: 'm2', model: 'claude-sonnet-4-20250514', content: 'x'.repeat(2000), usage: usage(50, 0, 0, 50) } }) + '\n';
    await log(root, 'one.jsonl', event('m1', 'r1', usage(1, 0, 0, 2)) + long + event('m3', 'r3', usage(3, 0, 0, 4)));
    let data = await read(root, { limits });
    assert.equal(data.status, 'ok');
    assert.equal(data.days[0].totalTokens, 10);
    if (!zstd) return;
    const file = path.join(root, 'projects', 'a', 'one.jsonl');
    await writeFile(`${file}.zst`, zlib.zstdCompressSync(await readFile(file)));
    await rm(file);
    data = await read(root, { limits });
    assert.equal(data.status, 'ok');
    assert.equal(data.days[0].totalTokens, 10);
  }));
