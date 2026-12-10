import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { promisify } from 'node:util';
import { TIME_ZONE } from '../lib/timezone.mjs';
import { writeAtomic } from '../lib/atomic-file.mjs';
import { readLines, isCompressed, isTranscript } from './sources/jsonl.mjs';

export const MAX_FILES = 50_000;
export const MAX_TOTAL_BYTES = 2 * 1024 * 1024 * 1024;
export const MAX_LINE_BYTES = 4 * 1024 * 1024;
export const MAX_LINES = 3_000_000;
export const MAX_CACHE_BYTES = 128 * 1024 * 1024;
export const CACHE_VERSION = 3;
const CACHE_FILE = 'claude-usage.json';
const MAX_SAFE = Number.MAX_SAFE_INTEGER;
const FIELDS = ['input_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens', 'output_tokens'];
const OUTPUT_KEYS = ['inputTokens', 'cacheReadTokens', 'cacheCreationTokens', 'outputTokens', 'totalTokens'];
const MODEL = /^claude-[a-z0-9][a-z0-9.-]{0,98}$/;
const WINDOWS = process.platform === 'win32';
// The callback realpath walks links itself without case changes.
const realpath = promisify(fs.realpath);
// Errors that Python's pathlib treats as "does not exist" rather than raising.
const IGNORED = new Set(['ENOENT', 'ENOTDIR', 'EBADF', 'ELOOP']);

class Unavailable extends Error {}
class OverBudget extends Unavailable {}

const unavailable = () => ({ provider: 'claude-code', status: 'unavailable' });
const notFound = () => ({ provider: 'claude-code', status: 'not-found' });

class PyFloat {
  constructor(value) {
    this.value = value;
  }
}

function reviver(_key, value, context) {
  if (typeof value !== 'number') return value;
  const source = context?.source ?? String(value);
  if (/[.eE]/.test(source)) return new PyFloat(value);
  return Number.isSafeInteger(value) ? value : BigInt(source);
}

// Python's json also accepts NaN, Infinity and -Infinity.
function parsePythonJson(text) {
  let index = 0;
  const space = () => {
    while (index < text.length && ' \t\n\r'.includes(text[index])) index++;
  };
  const fail = () => {
    throw new SyntaxError('Invalid JSON');
  };
  const value = () => {
    space();
    const char = text[index];
    if (char === '{') {
      index++;
      const object = {};
      space();
      if (text[index] === '}') {
        index++;
        return object;
      }
      for (;;) {
        space();
        if (text[index] !== '"') fail();
        const key = string();
        space();
        if (text[index++] !== ':') fail();
        Object.defineProperty(object, key, { value: value(), enumerable: true, writable: true, configurable: true });
        space();
        const next = text[index++];
        if (next === '}') return object;
        if (next !== ',') fail();
      }
    }
    if (char === '[') {
      index++;
      const array = [];
      space();
      if (text[index] === ']') {
        index++;
        return array;
      }
      for (;;) {
        array.push(value());
        space();
        const next = text[index++];
        if (next === ']') return array;
        if (next !== ',') fail();
      }
    }
    if (char === '"') return string();
    for (const [word, result] of [
      ['NaN', () => new PyFloat(Number.NaN)],
      ['Infinity', () => new PyFloat(Number.POSITIVE_INFINITY)],
      ['-Infinity', () => new PyFloat(Number.NEGATIVE_INFINITY)],
      ['true', () => true],
      ['false', () => false],
      ['null', () => null],
    ]) {
      if (text.startsWith(word, index)) {
        index += word.length;
        return result();
      }
    }
    const match = /-?(?:0|[1-9]\d*)(\.\d+)?([eE][-+]?\d+)?/y;
    match.lastIndex = index;
    const found = match.exec(text);
    if (!found) fail();
    index = match.lastIndex;
    return JSON.parse(found[0], reviver);
  };
  const string = () => {
    // JSON strings refuse raw control characters, as Python's json does.
    // oxlint-disable-next-line no-control-regex
    const pattern = /"(?:[^"\\\u0000-\u001f]|\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4}))*"/y;
    pattern.lastIndex = index;
    const found = pattern.exec(text);
    if (!found) fail();
    index = pattern.lastIndex;
    return JSON.parse(found[0]);
  };
  const result = value();
  space();
  if (index !== text.length) fail();
  return result;
}

function parseLine(text) {
  try {
    return JSON.parse(text, reviver);
  } catch {
    return parsePythonJson(text);
  }
}

const isDict = (value) =>
  value !== null && typeof value === 'object' && !Array.isArray(value) && !(value instanceof PyFloat);
const get = (object, key) => (Object.hasOwn(object, key) ? object[key] : undefined);
const isNone = (value) => value === undefined || value === null;
const number = (value) => (typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= MAX_SAFE ? value : null);

function codePointLength(text) {
  let count = 0;
  for (const _ of text) count++;
  return count;
}

// Python equality, where True == 1 == 1.0 and containers compare deeply.
function pyEqual(a, b) {
  const numeric = (value) =>
    typeof value === 'boolean' ? Number(value) : value instanceof PyFloat ? value.value : value;
  const kind = (value) => {
    if (isNone(value)) return 'none';
    if (typeof value === 'string') return 'string';
    if (Array.isArray(value)) return 'list';
    if (isDict(value)) return 'dict';
    return 'number';
  };
  const ka = kind(a);
  if (ka !== kind(b)) return false;
  if (ka === 'none') return true;
  if (ka === 'string') return a === b;
  // Loose equality compares BigInt and Number values exactly.
  // eslint-disable-next-line eqeqeq
  if (ka === 'number') return numeric(a) == numeric(b);
  if (ka === 'list') return a.length === b.length && a.every((value, index) => pyEqual(value, b[index]));
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((key) => Object.hasOwn(b, key) && pyEqual(a[key], b[key]));
}

function daysFromCivil(year, month, day) {
  const y = month <= 2 ? year - 1 : year;
  const era = Math.floor(y / 400);
  const yoe = y - era * 400;
  const doy = Math.floor((153 * (month + (month > 2 ? -3 : 9)) + 2) / 5) + day - 1;
  const doe = yoe * 365 + Math.floor(yoe / 4) - Math.floor(yoe / 100) + doy;
  return era * 146097 + doe - 719468;
}

function civilFromDays(days) {
  const z = days + 719468;
  const era = Math.floor(z / 146097);
  const doe = z - era * 146097;
  const yoe = Math.floor((doe - Math.floor(doe / 1460) + Math.floor(doe / 36524) - Math.floor(doe / 146096)) / 365);
  const doy = doe - (365 * yoe + Math.floor(yoe / 4) - Math.floor(yoe / 100));
  const mp = Math.floor((5 * doy + 2) / 153);
  const day = doy - Math.floor((153 * mp + 2) / 5) + 1;
  const month = mp < 10 ? mp + 3 : mp - 9;
  return [month <= 2 ? yoe + era * 400 + 1 : yoe + era * 400, month, day];
}

const daysInMonth = (year, month) =>
  month === 2 ? (year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0) ? 29 : 28) : [4, 6, 9, 11].includes(month) ? 30 : 31;
const US_PER_DAY = 86_400_000_000n;
const MIN_INSTANT = BigInt(daysFromCivil(1, 1, 1)) * US_PER_DAY;
const MAX_INSTANT = BigInt(daysFromCivil(9999, 12, 31) + 1) * US_PER_DAY - 1n;

// The parsers below follow CPython 3.9's C datetime.fromisoformat byte by byte,
// over UTF-8 bytes with a NUL terminator, including its lenient corners.
function parseDigits(bytes, position, count) {
  let value = 0;
  for (let offset = 0; offset < count; offset++) {
    const byte = bytes[position + offset];
    if (byte === undefined || byte < 48 || byte > 57) return null;
    value = value * 10 + byte - 48;
  }
  return [position + count, value];
}

function parseHourMinuteSecond(bytes, start, end) {
  const values = [0, 0, 0, 0];
  let position = start;
  for (let index = 0; index < 3; index++) {
    const found = parseDigits(bytes, position, 2);
    if (!found) return { code: -3 };
    [position, values[index]] = found;
    const char = bytes[position++];
    if (position >= end) return { code: char !== 0 ? 1 : 0, values };
    if (char === 58) continue;
    if (char === 46) break;
    return { code: -4 };
  }
  const remaining = end - position;
  if (remaining !== 6 && remaining !== 3) return { code: -3 };
  const found = parseDigits(bytes, position, remaining);
  if (!found) return { code: -3 };
  [position, values[3]] = found;
  if (remaining === 3) values[3] *= 1000;
  return { code: bytes[position] !== 0 ? 1 : 0, values };
}

function parseTime(bytes, start, end) {
  let tzPosition = start;
  do {
    if (bytes[tzPosition] === 43 || bytes[tzPosition] === 45) break;
  } while (++tzPosition < end);
  const time = parseHourMinuteSecond(bytes, start, tzPosition);
  if (time.code < 0) return { code: time.code };
  if (tzPosition === end) return time.code === 1 ? { code: -5 } : { code: 0, values: time.values };
  const tzLength = end - tzPosition;
  if (tzLength !== 6 && tzLength !== 9 && tzLength !== 16) return { code: -5 };
  const sign = bytes[tzPosition] === 45 ? -1 : 1;
  const zone = parseHourMinuteSecond(bytes, tzPosition + 1, end);
  if (zone.code !== 0) return { code: -5 };
  const [hour, minute, second, micro] = zone.values;
  return { code: 1, values: time.values, offset: sign * (hour * 3600 + minute * 60 + second), offsetMicro: sign * micro };
}

function timestamp(value) {
  if (typeof value !== 'string' || codePointLength(value) > 80) return null;
  // Python indexes by code point, not UTF-16 unit.
  // oxlint-disable-next-line typescript/no-misused-spread
  const points = [...value.replaceAll('Z', '+00:00')];
  if (points.length > 10 && /^[\uD800-\uDFFF]$/.test(points[10])) points[10] = 'T';
  if (points.some((point) => /^[\uD800-\uDFFF]$/.test(point))) return null;
  const text = Buffer.from(points.join(''), 'utf8');
  const bytes = new Uint8Array(text.length + 1);
  bytes.set(text);
  const year = parseDigits(bytes, 0, 4);
  if (!year || bytes[4] !== 45) return null;
  const month = parseDigits(bytes, 5, 2);
  if (!month || bytes[7] !== 45) return null;
  const day = parseDigits(bytes, 8, 2);
  if (!day || text.length <= 10) return null;
  const lead = bytes[10];
  const start = (lead & 0x80) === 0 ? 11 : (lead & 0xf0) === 0xe0 ? 13 : (lead & 0xf0) === 0xf0 ? 14 : 12;
  const time = parseTime(bytes, start, text.length);
  if (time.code < 0) return null;
  const [y, m, d] = [year[1], month[1], day[1]];
  const [hour, minute, second, micro] = time.values;
  if (y < 1 || m < 1 || m > 12 || d < 1 || d > daysInMonth(y, m) || hour > 23 || minute > 59 || second > 59) return null;
  if (time.code !== 1) return null;
  let offset = 0n;
  if (time.offset !== 0) {
    offset = BigInt(time.offset) * 1_000_000n + BigInt(time.offsetMicro);
    if (offset <= -US_PER_DAY || offset >= US_PER_DAY) return null;
  }
  const local =
    BigInt(daysFromCivil(y, m, d)) * US_PER_DAY + BigInt(((hour * 60 + minute) * 60 + second) * 1_000_000 + micro);
  const instant = local - offset;
  // Python raises OverflowError here, which the reader does not catch.
  if (instant < MIN_INSTANT || instant > MAX_INSTANT) throw new Unavailable();
  return instant;
}

const newYork = new Intl.DateTimeFormat('en-US', {
  timeZone: TIME_ZONE,
  hourCycle: 'h23',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
});
const offsets = new Map();

// Zone changes fall on whole UTC hours.
function newYorkOffset(seconds) {
  const hourKey = Math.floor(seconds / 3600);
  if (offsets.has(hourKey)) return offsets.get(hourKey);
  const parts = Object.fromEntries(newYork.formatToParts(new Date(hourKey * 3_600_000)).map((part) => [part.type, part.value]));
  const localOfDay = Number(parts.hour) * 3600 + Number(parts.minute) * 60 + Number(parts.second);
  const utcOfDay = ((hourKey * 3600) % 86400 + 86400) % 86400;
  let offset = localOfDay - utcOfDay;
  if (offset > 43200) offset -= 86400;
  if (offset <= -43200) offset += 86400;
  offsets.set(hourKey, offset);
  return offset;
}

function newYorkDayAndHour(instant) {
  let seconds = instant / 1_000_000n;
  if (instant % 1_000_000n < 0n) seconds -= 1n;
  const utcSeconds = Number(seconds);
  const local = utcSeconds + newYorkOffset(utcSeconds);
  const days = Math.floor(local / 86400);
  if (BigInt(days) * US_PER_DAY < MIN_INSTANT) throw new Unavailable();
  const [year, month, day] = civilFromDays(days);
  const pad = (value, width) => String(value).padStart(width, '0');
  return [`${pad(year, 4)}-${pad(month, 2)}-${pad(day, 2)}`, Math.floor((local - days * 86400) / 3600)];
}

function modelName(value) {
  return typeof value === 'string' && MODEL.test(value) ? value : 'unknown';
}

const pathApi = WINDOWS ? path.win32 : path.posix;
const pathParts = (value) => {
  const parsed = pathApi.parse(value);
  const rest = value.slice(parsed.root.length).split(WINDOWS ? /[\\/]+/ : /\/+/).filter((part) => part && part !== '.');
  return [parsed.root, ...rest].map((part) => (WINDOWS ? part.toLowerCase() : part));
};
function compareText(a, b) {
  const left = [...a];
  const right = [...b];
  for (let index = 0; index < Math.min(left.length, right.length); index++) {
    const difference = left[index].codePointAt(0) - right[index].codePointAt(0);
    if (difference) return difference;
  }
  return left.length - right.length;
}
function compareParts(a, b) {
  for (let index = 0; index < Math.min(a.length, b.length); index++) {
    const difference = compareText(a[index], b[index]);
    if (difference) return difference;
  }
  return a.length - b.length;
}
const samePath = (a, b) => compareParts(pathParts(a), pathParts(b)) === 0;
function beneath(child, root) {
  const childParts = pathParts(child);
  const rootParts = pathParts(root);
  return rootParts.length <= childParts.length && compareParts(childParts.slice(0, rootParts.length), rootParts) === 0;
}
function purePath(value) {
  const parsed = pathApi.parse(value);
  const rest = value.slice(parsed.root.length).split(WINDOWS ? /[\\/]+/ : /\/+/).filter((part) => part && part !== '.');
  const joined = parsed.root + rest.join(pathApi.sep);
  return joined || '.';
}

async function statOrIgnored(file, follow) {
  try {
    return await (follow ? fs.promises.stat(file) : fs.promises.lstat(file));
  } catch (error) {
    if (IGNORED.has(error?.code)) return null;
    throw error;
  }
}
const isSymlink = async (file) => (await statOrIgnored(file, false))?.isSymbolicLink() ?? false;
const isDir = async (file) => (await statOrIgnored(file, true))?.isDirectory() ?? false;
const isFile = async (file) => (await statOrIgnored(file, true))?.isFile() ?? false;

async function walk(directory, projects, found, limits) {
  if ((await isSymlink(directory)) || !beneath(await realpath(directory), projects)) throw new Unavailable();
  const entries = await fs.promises.readdir(directory, { withFileTypes: true });
  const folders = [];
  for (const entry of entries) {
    const full = pathApi.join(directory, entry.name);
    if (entry.isSymbolicLink()) {
      // Python lists a link to a folder as a folder and refuses it.
      let target = null;
      try {
        target = await fs.promises.stat(full);
      } catch {
        target = null;
      }
      if (target?.isDirectory() || isTranscript(entry.name)) throw new Unavailable();
      continue;
    }
    if (entry.isDirectory()) {
      folders.push(full);
      continue;
    }
    if (!isTranscript(entry.name)) continue;
    if ((await isSymlink(full)) || !(await isFile(full))) throw new Unavailable();
    found.files.push(full);
    if (found.files.length > limits.MAX_FILES) throw new Unavailable();
  }
  for (const folder of folders) await walk(folder, projects, found, limits);
}

const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const BLANK = new Set([0x20, 0x09, 0x0a, 0x0d, 0x0b, 0x0c]);

const SKIP = Symbol('skip');
function observe(event) {
  if (!isDict(event)) return null;
  if (get(event, 'type') !== 'assistant') return null;
  const message = get(event, 'message');
  if (!isDict(message) || get(message, 'role') !== 'assistant') throw new Unavailable();
  const usage = get(message, 'usage');
  if (!isDict(usage)) throw new Unavailable();
  // A request with no prompt caching may leave out the two cache counts: absent is 0, unreadable is not.
  const values = FIELDS.map((field) => (field.startsWith('cache_') && get(usage, field) === undefined ? 0 : number(get(usage, field))));
  const id = get(message, 'id');
  const requestId = get(event, 'requestId');
  const instant = timestamp(get(event, 'timestamp'));
  if (typeof id !== 'string' || !(codePointLength(id) > 0 && codePointLength(id) <= 256) || instant === null || values.includes(null))
    throw new Unavailable();
  const rawModel = get(message, 'model');
  // Client-generated API errors carry no recorded request usage.
  // The client also writes placeholder replies with no request identity.
  const clientFlag = get(event, 'isApiErrorMessage');
  if (rawModel === '<synthetic>' && values.every((value) => value === 0) && (clientFlag === true || (clientFlag === false && isNone(requestId))))
    return SKIP;
  if (typeof requestId !== 'string' || !(codePointLength(requestId) > 0 && codePointLength(requestId) <= 256)) throw new Unavailable();
  // Only hashes of the identity and of a model's text are kept, in memory and in the cache.
  // Two hashes are equal exactly when the texts are, which is all the merge compares.
  const key = createHash('sha256').update(JSON.stringify([id, requestId])).digest('hex').slice(0, 32);
  const raw = typeof rawModel === 'string' ? createHash('sha256').update(`model:${rawModel}`).digest('hex').slice(0, 32) : rawModel;
  return { key, instant, model: modelName(rawModel), raw, values };
}

// folder: the log folder the observation was read from. A request keeps every folder it was read from.
function addRecord(records, { key, instant, model, raw, values }, folder = null) {
  const prior = records.get(key);
  const folders = new Set(prior?.folders ?? []);
  if (folder !== null) folders.add(folder);
  const current = { instant, model, raw, values, folders };
  if (!prior) {
    records.set(key, current);
    return;
  }
  const earliest = prior.instant <= current.instant ? prior.instant : current.instant;
  // Streamed chunks of one request: the one with the larger total is kept, with its model, and on a tie the first, as
  // scripts/sources/claude.mjs does. Counts that move in different directions, or chunks that name different models,
  // are not a reason to drop the day.
  const sum = (values) => values.reduce((total, value) => total + value, 0);
  records.set(key, { ...(sum(current.values) > sum(prior.values) ? current : prior), instant: earliest, folders });
}

function fileLog() {
  const last = new Map();
  return {
    saw: false,
    cacheable: true,
    list: [],
    add(observation) {
      const prior = last.get(observation.key);
      if (prior && pyEqual(prior.raw, observation.raw) && prior.values.every((value, index) => value === observation.values[index])) {
        if (observation.instant < prior.instant) prior.instant = observation.instant;
        return;
      }
      if (typeof observation.raw !== 'string' && !isNone(observation.raw)) this.cacheable = false;
      const kept = { ...observation, raw: isNone(observation.raw) ? null : observation.raw };
      last.set(observation.key, kept);
      this.list.push(kept);
    },
  };
}

function lineReader(state, log, limits) {
  const count = (lines, bytes) => {
    state.lines += lines;
    state.bytesRead += bytes;
    if (state.lines > limits.MAX_LINES || state.bytesRead > limits.MAX_TOTAL_BYTES) throw new OverBudget();
  };
  // length: the line's bytes with its newline, which a compressed line comes without.
  // A line over MAX_LINE_BYTES is skipped unread, as scripts/sources/claude.mjs skips one. Another streamed
  // chunk of the same request usually carries its usage. unfinished: a last line with no newline yet, which
  // a log still being written has, so one that does not parse is left for a later run.
  const handleLine = (line, length = line.length, unfinished = false) => {
    count(1, length);
    if (line.length > limits.MAX_LINE_BYTES) return;
    if (line.every((byte) => BLANK.has(byte))) return;
    let event;
    try {
      event = parseLine(decoder.decode(line));
    } catch {
      if (unfinished) return;
      throw new Unavailable();
    }
    const observation = observe(event);
    if (observation === null) return;
    log.saw = true;
    if (observation !== SKIP) log.add(observation);
  };
  return { count, handleLine };
}

// A .jsonl.zst transcript is decompressed by the shared stream reader and read whole. A line too long to
// keep comes back as its first and last 64 KB of text, so only its start decides whether it may be skipped.
async function readCompressedFile(file, state, log, limits) {
  const { count, handleLine } = lineReader(state, log, limits);
  const big = () => count(1, limits.MAX_LINE_BYTES + 1);
  await readLines(file, { raw: true, maxLineBytes: limits.MAX_LINE_BYTES, big }, (line) => handleLine(line, line.length + 1));
}

// A plain log is read up to size, the size it had when this run looked at it, so lines a live session
// appends meanwhile are left for the next run.
async function readFile(file, size, state, log, limits) {
  if (isCompressed(file)) return readCompressedFile(file, state, log, limits);
  const handle = await fs.promises.open(file, 'r');
  try {
    const chunk = Buffer.allocUnsafe(1024 * 1024);
    let pending = [];
    let pendingLength = 0;
    let skipping = false;
    let remaining = size;
    const { count, handleLine } = lineReader(state, log, limits);
    for (;;) {
      const { bytesRead } = remaining > 0 ? await handle.read(chunk, 0, Math.min(chunk.length, remaining), null) : { bytesRead: 0 };
      if (bytesRead === 0) break;
      remaining -= bytesRead;
      let start = 0;
      if (skipping) {
        const newline = chunk.indexOf(0x0a);
        if (newline === -1 || newline >= bytesRead) {
          count(0, bytesRead);
          continue;
        }
        count(1, newline + 1);
        skipping = false;
        start = newline + 1;
      }
      for (;;) {
        const newline = chunk.indexOf(0x0a, start);
        if (newline === -1 || newline >= bytesRead) break;
        const piece = chunk.subarray(start, newline + 1);
        const line = pendingLength ? Buffer.concat([...pending, piece]) : Buffer.from(piece);
        pending = [];
        pendingLength = 0;
        handleLine(line);
        start = newline + 1;
      }
      if (start < bytesRead) {
        pending.push(Buffer.from(chunk.subarray(start, bytesRead)));
        pendingLength += bytesRead - start;
        if (pendingLength > limits.MAX_LINE_BYTES) {
          count(0, pendingLength);
          pending = [];
          pendingLength = 0;
          skipping = true;
        }
      }
    }
    if (skipping) count(1, 0);
    else if (pendingLength) handleLine(Buffer.concat(pending), pendingLength, true);
  } finally {
    await handle.close();
  }
}

function summarize(records) {
  const days = new Map();
  for (const { instant, model, values } of records.values()) {
    const [date, hour] = newYorkDayAndHour(instant);
    if (!days.has(date)) {
      days.set(date, {
        date,
        inputTokens: 0,
        cacheReadTokens: 0,
        cacheCreationTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
        requestCount: 0,
        models: new Map(),
        hours: Array(24).fill(0),
      });
    }
    const row = days.get(date);
    if (!row.models.has(model)) {
      row.models.set(model, {
        model,
        inputTokens: 0,
        cacheReadTokens: 0,
        cacheCreationTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
        requestCount: 0,
      });
    }
    const modelRow = row.models.get(model);
    const amounts = [...values, values.reduce((total, value) => total + value, 0)];
    row.hours[hour] += amounts[4];
    for (const target of [row, modelRow]) {
      OUTPUT_KEYS.forEach((key, index) => {
        if (target[key] + amounts[index] > MAX_SAFE) throw new Unavailable();
        target[key] += amounts[index];
      });
      if (target.requestCount >= MAX_SAFE) throw new Unavailable();
      target.requestCount += 1;
    }
  }
  return [...days.keys()].sort(compareText).map((date) => {
    const row = days.get(date);
    row.models = [...row.models.keys()].sort(compareText).map((name) => row.models.get(name));
    return row;
  });
}

const HEX = /^[0-9a-f]{32}$/;
const DIGITS = /^-?\d{1,25}$/;
const hashText = (text) => createHash('sha256').update(text).digest('hex').slice(0, 32);
// The change time is set by the system on every write, so a copy that restores the old size and time still differs.
// The device number is left out: macOS numbers volumes as it mounts them, so after a restart every unchanged log
// would read as new, and rereading them all at once runs past the read limits.
const identity = (info) => [info.ino, info.size, info.mtimeNs, info.ctimeNs].map(String);

async function loadCache(directory, rootKey) {
  if (typeof directory !== 'string' || !directory) return null;
  try {
    const file = pathApi.join(directory, CACHE_FILE);
    const info = await fs.promises.lstat(file);
    if (!info.isFile() || info.size > MAX_CACHE_BYTES) return new Map();
    const data = JSON.parse(await fs.promises.readFile(file, 'utf8'));
    if (!isDict(data) || data.version !== CACHE_VERSION || data.root !== rootKey || !isDict(data.files)) return new Map();
    return new Map(Object.entries(data.files));
  } catch {
    return new Map();
  }
}

function cachedLog(entry, info) {
  if (!isDict(entry) || !Array.isArray(entry.at) || entry.at.length !== 4 || typeof entry.saw !== 'boolean' || !Array.isArray(entry.records))
    return null;
  const at = identity(info);
  if (entry.at.some((value, index) => value !== at[index])) return null;
  const list = [];
  for (const row of entry.records) {
    if (!Array.isArray(row) || row.length !== 8 || typeof row[0] !== 'string' || !HEX.test(row[0]) || typeof row[1] !== 'string' || !DIGITS.test(row[1]) ||
      !(row[2] === 'unknown' || (typeof row[2] === 'string' && MODEL.test(row[2]))) || !(row[3] === null || (typeof row[3] === 'string' && HEX.test(row[3]))) ||
      !row.slice(4).every((value) => number(value) !== null))
      return null;
    const instant = BigInt(row[1]);
    if (instant < MIN_INSTANT || instant > MAX_INSTANT) return null;
    list.push({ key: row[0], instant, model: row[2], raw: row[3], values: row.slice(4) });
  }
  return { saw: entry.saw, cacheable: true, list };
}

async function saveCache(directory, rootKey, logs, carry = new Map()) {
  if (typeof directory !== 'string' || !directory) return;
  const file = pathApi.join(directory, CACHE_FILE);
  const files = Object.fromEntries(carry);
  for (const { name, info, log } of logs) {
    if (!log.cacheable) continue;
    files[hashText(name)] = { at: identity(info), saw: log.saw,
      records: log.list.map(({ key, instant, model, raw, values }) => [key, String(instant), model, raw, ...values]) };
  }
  try {
    const text = JSON.stringify({ version: CACHE_VERSION, root: rootKey, files });
    if (Buffer.byteLength(text) > MAX_CACHE_BYTES) await fs.promises.unlink(file).catch(() => {});
    else await writeAtomic(file, text);
  } catch {
    // The cache only saves time. The report stands without it.
  }
}

export async function collectClaudeUsage(claudeFolder, { now = new Date(), limits = {}, cacheDirectory = null, onOldestLog = null, onSources = null } = {}) {
  void now;
  const caps = { MAX_FILES, MAX_TOTAL_BYTES, MAX_LINE_BYTES, MAX_LINES, ...limits };
  try {
    if (typeof claudeFolder !== 'string') return unavailable();
    const supplied = purePath(claudeFolder);
    if ((await isSymlink(supplied)) || !(await isDir(supplied))) return unavailable();
    const root = await realpath(supplied);
    const projects = pathApi.join(root, 'projects');
    if (!(await statOrIgnored(projects, true))) return notFound();
    if ((await isSymlink(projects)) || !(await isDir(projects)) || !samePath(await realpath(projects), projects)) return unavailable();
    const found = { files: [] };
    await walk(projects, projects, found, caps);
    if (!found.files.length) return notFound();
    const rootKey = hashText(projects);
    const cache = await loadCache(cacheDirectory, rootKey);
    const state = { lines: 0, bytesRead: 0 };
    const logs = [];
    let reread = 0;
    const sorted = found.files.map((file) => [pathParts(file), file]).sort((a, b) => compareParts(a[0], b[0]));
    for (const [, file] of sorted) {
      if ((await isSymlink(file)) || !(await isFile(file))) return unavailable();
      const resolved = await realpath(file);
      if (!beneath(resolved, projects) || !samePath(resolved, file)) return unavailable();
      const name = pathApi.relative(projects, file);
      const before = await fs.promises.stat(file, { bigint: true });
      let log = cache ? cachedLog(cache.get(hashText(name)), before) : null;
      if (!log) {
        log = fileLog();
        reread++;
        try {
          await readFile(file, Number(before.size), state, log, caps);
        } catch (error) {
          if (!(error instanceof OverBudget) || !cache || reread === 1) throw error;
          const done = new Set(logs.map(({ name }) => hashText(name)));
          await saveCache(cacheDirectory, rootKey, logs, new Map([...cache].filter(([key]) => !done.has(key))));
          return unavailable();
        }
        // A log that only grew was read to its earlier size. One replaced or cut short meanwhile was not.
        const after = await fs.promises.stat(file, { bigint: true });
        if (before.dev !== after.dev || before.ino !== after.ino || after.size < before.size ||
          (after.size === before.size && before.mtimeNs !== after.mtimeNs))
          return unavailable();
      }
      logs.push({ name, info: before, log });
    }
    const records = new Map();
    for (const { name, log } of logs) for (const observation of log.list) addRecord(records, observation, pathApi.dirname(name));
    if (!logs.some(({ log }) => log.saw) || !records.size) return unavailable();
    const days = summarize(records);
    if (cache && (reread || cache.size !== logs.length)) await saveCache(cacheDirectory, rootKey, logs);
    // onOldestLog gets when the oldest log still on disk was last written. Cleanup deletes the oldest logs
    // first, so a later day has all of its logs (scripts/token-store.mjs keepTokenDays).
    onOldestLog?.(logs.reduce((oldest, { info }) => Math.min(oldest, Number(info.mtimeNs / 1000000n)), Infinity));
    // onSources gets the log folders, relative to projects, that fed each day and every folder that holds logs now,
    // so a saved day shrinks only while all of its folders remain (scripts/token-store.mjs keepTokenDays).
    if (onSources) {
      const byDate = new Map();
      for (const { instant, folders } of records.values()) {
        const [date] = newYorkDayAndHour(instant);
        if (!byDate.has(date)) byDate.set(date, new Set());
        for (const folder of folders) byDate.get(date).add(folder);
      }
      onSources({ byDate, present: new Set(found.files.map((file) => pathApi.dirname(pathApi.relative(projects, file)))) });
    }
    return { provider: 'claude-code', status: 'ok', scope: 'Recorded Claude Code requests', days };
  } catch {
    return unavailable();
  }
}

// Serialize like Python's json.dumps, with ", " and ": " separators.
