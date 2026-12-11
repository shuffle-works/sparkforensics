import { describe, it, expect, vi } from 'vitest';
import { gzipSync, zipSync } from '../src/vendor/fflate.js';
import { zstdCompressSync } from 'node:zlib';
import { Decompress as ZstdDecompress } from '../src/vendor/fzstd.js';
import { decodeLz4Block, createLz4BlockDecoder } from '../src/lz4-block.ts';
import { decodeSnappyBlock, createSnappyBlockDecoder } from '../src/snappy-block.ts';
import { createState, dispatchLine, runParse } from '../src/parser-worker.ts';
import { createZstdWorkerHandler } from '../src/zstd-worker.ts';
import { createWorkerZstdDecoders } from '../src/zstd-worker-client.ts';
import { createModelCallbacks } from '../src/model-assembler.ts';
import { routeMessage } from '../src/ingest.ts';
import { emptyAppModel } from '../src/run-serialization.ts';
import { InputLimitError, MAX_BLOCK_BYTES } from '../src/decode-limits.ts';
import { createNativeZstdDecoder, createThreadedZstdDecoder, nativeZstdAvailable } from '../src/cli/native-zstd.ts';

/** @typedef {import('../src/parser-messages.ts').ParserMessage} ParserMessage */

// Damaged and hostile input: every case is built from a few bytes in the test.

const MIB = 1024 * 1024;

/** @param {...Uint8Array} parts */
function concat(...parts) {
  const out = new Uint8Array(parts.reduce((sum, p) => sum + p.length, 0));
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
}

/** @param {Uint8Array} bytes @param {string} [name] */
function fakeFile(bytes, name = 'eventlog') {
  return {
    name,
    size: bytes.length,
    slice(/** @type {number} */ start, /** @type {number} */ end) {
      const view = bytes.subarray(start, end);
      return { async arrayBuffer() { return view.slice().buffer; } };
    },
  };
}

/** @param {Uint8Array} bytes @param {string} name @param {import('../src/decode-limits.ts').DecodeLimits extends infer L ? Partial<L> : never} [limits] @param {number} [chunkSize] @param {import('../src/parser-worker.ts').ZstdDecoderFactory} [zstdDecoder] */
async function parseError(bytes, name, limits, chunkSize, zstdDecoder) {
  /** @type {ParserMessage[]} */
  const emitted = [];
  await runParse(fakeFile(bytes, name), createState(), { emit: (m) => emitted.push(m), limits, chunkSize, zstdDecoder });
  return emitted;
}

/** @param {ParserMessage[]} emitted */
const errorOf = (emitted) => {
  const error = emitted.find((m) => m.type === 'error');
  return error && error.type === 'error' ? error.message : undefined;
};

// --- LZ4 ---------------------------------------------------------------------------------------

const LZ4_METHOD = 0x20;
/** @param {number} method @param {number} compressed @param {number} decompressed */
function lz4Header(method, compressed, decompressed) {
  const header = new Uint8Array(21);
  header.set([76, 90, 52, 66, 108, 111, 99, 107]);
  header[8] = method;
  const view = new DataView(header.buffer);
  view.setUint32(9, compressed, true);
  view.setUint32(13, decompressed, true);
  return header;
}
/** @param {number[]} body @param {number} declared */
const lz4Block = (body, declared) => concat(lz4Header(LZ4_METHOD, body.length, declared), new Uint8Array(body));

// One sequence: 6 literals and no match, under a header that declares 1000 bytes.
const SHORT_LZ4 = lz4Block([0x60, 1, 2, 3, 4, 5, 6], 1000);
// One literal, then a match whose offset (5) reaches before the start of the output.
const LZ4_OFFSET_PAST_START = lz4Block([0x10, 97, 5, 0], 5);

describe('LZ4Block corruption', () => {
  it('rejects a block that yields fewer bytes than its header declares', () => {
    expect(() => decodeLz4Block(SHORT_LZ4)).toThrow(/Corrupt LZ4Block.*6 bytes.*1000/);
    const decoder = createLz4BlockDecoder(() => {});
    expect(() => decoder.push(SHORT_LZ4)).toThrow(/Corrupt LZ4Block/);
  });

  it('rejects a match offset that points before the start of the output', () => {
    expect(() => decodeLz4Block(LZ4_OFFSET_PAST_START)).toThrow(/offset/);
  });

  it('rejects a zero match offset', () => {
    expect(() => decodeLz4Block(lz4Block([0x10, 97, 0, 0], 5))).toThrow(/offset/);
  });

  it('rejects a literal run longer than the block', () => {
    expect(() => decodeLz4Block(lz4Block([0x50, 1, 2], 5))).toThrow(/literal/);
  });

  it('rejects a declared length over the limit before it sizes any buffer', () => {
    const header = lz4Header(LZ4_METHOD, 7, 0xffffffff);
    expect(() => decodeLz4Block(header)).toThrow(/limit/);
    expect(() => createLz4BlockDecoder(() => {}).push(header)).toThrow(/limit/);
  });

  it('accepts a block at the limit length in its header', () => {
    const decoder = createLz4BlockDecoder(() => {});
    expect(() => decoder.push(lz4Header(LZ4_METHOD, 7, MAX_BLOCK_BYTES))).not.toThrow();
  });

  it('rejects an oversized compressed length on the first push, not after it buffers the body', () => {
    const decoder = createLz4BlockDecoder(() => {});
    expect(() => decoder.push(lz4Header(LZ4_METHOD, 0x7fffffff, 100))).toThrow(/limit/);
  });

  it('reassembles a block that arrives in many small slices', () => {
    const block = lz4Block([0x60, 1, 2, 3, 4, 5, 6], 6);
    /** @type {number[]} */
    const seen = [];
    const decoder = createLz4BlockDecoder((chunk) => seen.push(chunk.length));
    for (let i = 0; i < block.length; i++) decoder.push(block.subarray(i, i + 1));
    decoder.end();
    expect(seen).toEqual([6]);
  });

  it('reports a corrupt stream as an error, not a finished parse', async () => {
    const emitted = await parseError(SHORT_LZ4, 'eventlog.lz4');
    expect(errorOf(emitted)).toMatch(/Corrupt LZ4Block/);
    expect(emitted.some((m) => m.type === 'done')).toBe(false);
  });
});

// --- Snappy ------------------------------------------------------------------------------------

const SNAPPY_HEADER = new Uint8Array([0x82, 0x53, 0x4e, 0x41, 0x50, 0x50, 0x59, 0, 0, 0, 0, 1, 0, 0, 0, 1]);
/** @param {number} value */
const be32 = (value) => { const b = new Uint8Array(4); new DataView(b.buffer).setUint32(0, value); return b; };
/** @param {number[]} raw */
const snappyStream = (raw) => concat(SNAPPY_HEADER, be32(raw.length), new Uint8Array(raw));

// Declares 1000 bytes (varint 0xE8 0x07) and holds one 6-byte literal.
const SHORT_SNAPPY = snappyStream([0xe8, 0x07, 0x14, 1, 2, 3, 4, 5, 6]);
// Declares 5 bytes: one literal, then a 1-byte-offset copy of 4 from offset 5.
const SNAPPY_OFFSET_PAST_START = snappyStream([5, 0x00, 97, 0x01, 5]);

describe('Snappy corruption', () => {
  it('rejects a block that yields fewer bytes than its prefix declares', () => {
    expect(() => decodeSnappyBlock(SHORT_SNAPPY)).toThrow(/Corrupt Snappy block.*6 bytes.*1000/);
    expect(() => createSnappyBlockDecoder(() => {}).push(SHORT_SNAPPY)).toThrow(/Corrupt Snappy block/);
  });

  it('rejects a copy offset that points before the start of the output', () => {
    expect(() => decodeSnappyBlock(SNAPPY_OFFSET_PAST_START)).toThrow(/offset/);
  });

  it('rejects a declared length over the limit', () => {
    const huge = snappyStream([0xff, 0xff, 0xff, 0xff, 0x0f]);
    expect(() => decodeSnappyBlock(huge)).toThrow(/limit/);
  });

  it('rejects a block length over the limit on the first push', () => {
    const decoder = createSnappyBlockDecoder(() => {});
    expect(() => decoder.push(concat(SNAPPY_HEADER, be32(0x7fffffff)))).toThrow(/limit/);
  });

  it('reassembles a block that arrives in many small slices', () => {
    const stream = snappyStream([6, 0x14, 1, 2, 3, 4, 5, 6]);
    /** @type {number[]} */
    const seen = [];
    const decoder = createSnappyBlockDecoder((chunk) => seen.push(chunk.length));
    for (let i = 0; i < stream.length; i++) decoder.push(stream.subarray(i, i + 1));
    decoder.end();
    expect(seen).toEqual([6]);
  });
});

// --- Output and line limits --------------------------------------------------------------------

describe('decompressed output limits', () => {
  const zeros = new Uint8Array(24 * MIB);

  it('stops a gzip file whose slice inflates past the per-push limit', async () => {
    const message = errorOf(await parseError(gzipSync(zeros), 'bomb.gz', { outputPerPush: 64 * 1024 }));
    expect(message).toMatch(/Output too large/);
    expect(message).not.toMatch(/Could not decompress/);
  });

  it('stops a zip entry whose slice inflates past the per-push limit', async () => {
    const zip = zipSync({ eventlog: zeros });
    expect(errorOf(await parseError(zip, 'bomb.zip', { outputPerPush: 2 * MIB }))).toMatch(/Output too large/);
  });

  it('stops a zip entry that passes the per-entry limit over many slices', async () => {
    const zip = zipSync({ eventlog: zeros });
    const message = errorOf(await parseError(zip, 'bomb.zip', { outputPerPush: 1024 * MIB, outputPerEntry: 4 * MIB }, 64));
    expect(message).toMatch(/Output too large/);
  });

  it('stops a zstd stream in the decompress worker once a slice passes its limit', () => {
    /** @type {import('../src/zstd-worker.ts').ZstdWorkerReply[]} */
    const posted = [];
    const handle = createZstdWorkerHandler((msg) => posted.push(msg), 64 * 1024, MIB);
    handle({ type: 'start', id: 1 });
    handle({ type: 'data', id: 1, seq: 0, bytes: new Uint8Array(zstdCompressSync(zeros)).buffer, final: true });
    const decoded = posted.reduce((sum, m) => sum + (m.type === 'chunk' ? m.length : 0), 0);
    expect(posted.at(-1)).toMatchObject({ type: 'error', message: expect.stringMatching(/Output too large/), limit: true });
    expect(posted.some((m) => m.type === 'consumed')).toBe(false);
    expect(decoded).toBeLessThanOrEqual(MIB);
  });

  it('fails a zstd stream when the worker posts more than one slice may produce', async () => {
    /** @type {unknown[]} */
    const sent = [];
    /** @type {import('../src/zstd-worker-client.ts').ZstdWorkerPort} */
    const port = { postMessage: (msg) => { sent.push(msg); }, onmessage: null, onerror: null, terminate() {} };
    const decoder = createWorkerZstdDecoders(() => port, () => { throw new Error('unused'); }, { maxOutputPerSlice: 100 })(() => {});
    const first = decoder.push(new Uint8Array(4), false);
    await new Promise((resolve) => setTimeout(resolve, 0));
    port.onmessage?.(/** @type {MessageEvent} */ (/** @type {unknown} */ ({ data: { type: 'ready' } })));
    await first;
    port.onmessage?.(/** @type {MessageEvent} */ (/** @type {unknown} */ ({ data: { type: 'chunk', id: 0, bytes: new ArrayBuffer(200), length: 200 } })));
    await expect(decoder.push(new Uint8Array(4), false)).rejects.toThrow(/Output too large/);
    expect(sent).toContainEqual({ type: 'cancel', id: 0 });
  });

  it.runIf(nativeZstdAvailable).each([
    ['threaded', createThreadedZstdDecoder],
    ['inline', createNativeZstdDecoder],
  ])('reads one %s native zstd frame that decodes past the per-push limit', async (_, decoder) => {
    const start = new TextEncoder().encode('{"Event":"SparkListenerApplicationStart","App ID":"a","App Name":"t","Timestamp":1}\n');
    const log = concat(start, new Uint8Array(24 * MIB).fill(10));
    const frame = new Uint8Array(zstdCompressSync(log));
    expect(errorOf(await parseError(frame, 'eventlog.zst', { outputPerPush: 2 * MIB }, undefined, decoder))).toBeUndefined();
    const zip = zipSync({ 'eventlog.zst': frame });
    expect(errorOf(await parseError(zip, 'logs.zip', { outputPerPush: 2 * MIB }, undefined, decoder))).toBeUndefined();
  });

  it.runIf(nativeZstdAvailable)('stops a native zstd zip entry that passes the per-entry limit', async () => {
    const zip = zipSync({ 'eventlog.zst': new Uint8Array(zstdCompressSync(new Uint8Array(24 * MIB).fill(10))) });
    const message = errorOf(await parseError(zip, 'logs.zip', { outputPerEntry: 4 * MIB }, undefined, createNativeZstdDecoder));
    expect(message).toMatch(/^Could not read "eventlog\.zst" in the zip archive: Output too large/);
  });

  it.runIf(nativeZstdAvailable).each([
    ['threaded', createThreadedZstdDecoder],
    ['inline', createNativeZstdDecoder],
  ])('stops a plain %s native zstd file that passes the per-entry limit', async (_, decoder) => {
    const bomb = new Uint8Array(zstdCompressSync(new Uint8Array(24 * MIB).fill(10)));
    const message = errorOf(await parseError(bomb, 'bomb.zst', { outputPerEntry: 4 * MIB }, undefined, decoder));
    expect(message).toMatch(/^Could not read "bomb\.zst": Output too large/);
  });

  it('stops a zstd stream in the in-thread fallback once a slice passes its limit', async () => {
    const decoders = createWorkerZstdDecoders(
      () => { throw new Error('workers blocked'); },
      (onChunk) => new (/** @type {new (onChunk: (chunk: Uint8Array) => void) => { push(chunk: Uint8Array, final?: boolean): void }} */ (/** @type {unknown} */ (ZstdDecompress)))(onChunk),
      { maxOutputPerSlice: MIB, onFallback: () => {} },
    );
    let decoded = 0;
    const decoder = decoders((chunk) => { decoded += chunk.length; });
    const bomb = new Uint8Array(zstdCompressSync(new Uint8Array(24 * MIB).fill(10)));
    await expect(Promise.resolve().then(() => decoder.push(bomb, true))).rejects.toThrow(/Output too large/);
    expect(decoded).toBeLessThanOrEqual(MIB);
  });

  it('reports a limit error from the decompress worker as a limit error, not a codec failure', async () => {
    /** @type {import('../src/zstd-worker-client.ts').ZstdWorkerPort} */
    const port = { postMessage() {}, onmessage: null, onerror: null, terminate() {} };
    const decoder = createWorkerZstdDecoders(() => port, () => { throw new Error('unused'); })(() => {});
    const first = decoder.push(new Uint8Array(4), false);
    await new Promise((resolve) => setTimeout(resolve, 0));
    port.onmessage?.(/** @type {MessageEvent} */ (/** @type {unknown} */ ({ data: { type: 'ready' } })));
    await first;
    port.onmessage?.(/** @type {MessageEvent} */ (/** @type {unknown} */ ({ data: { type: 'error', id: 0, message: 'Output too large: x', limit: true } })));
    await expect(decoder.push(new Uint8Array(4), false)).rejects.toBeInstanceOf(InputLimitError);
  });

  it('reports a zip entry line past the limit as "line too long", not a codec failure', async () => {
    const zip = zipSync({ eventlog: new Uint8Array(3 * MIB).fill(97) });
    const message = errorOf(await parseError(zip, 'logs.zip', { lineChars: MIB }));
    expect(message).toMatch(/^Could not read "eventlog" in the zip archive: Line too long/);
  });

  it('reports a line past the limit as "line too long"', async () => {
    const message = errorOf(await parseError(new Uint8Array(3 * MIB).fill(97), 'eventlog', { lineChars: MIB }));
    expect(message).toMatch(/Line too long/);
    expect(message).not.toMatch(/Could not decompress/);
  });

  it('reads a line under the limit', async () => {
    const line = '{"Event":"SparkListenerApplicationStart","App ID":"a","App Name":"t","Timestamp":1}\n';
    const emitted = await parseError(new TextEncoder().encode(line), 'eventlog', { lineChars: line.length + 1 });
    expect(errorOf(emitted)).toBeUndefined();
  });
});

// --- SQL executions and task ends ----------------------------------------------------------------

const SQL = 'org.apache.spark.sql.execution.ui.SparkListenerSQL';
const START = (/** @type {number} */ id) => JSON.stringify({ Event: `${SQL}ExecutionStart`, executionId: id, description: 'q', sparkPlanInfo: { nodeName: 'Initial', children: [], metrics: [] }, time: 0 });
const UPDATE = (/** @type {number} */ id, /** @type {string} */ nodeName) => JSON.stringify({ Event: `${SQL}AdaptiveExecutionUpdate`, executionId: id, physicalPlanDescription: 'p', sparkPlanInfo: { nodeName, children: [], metrics: [] } });
const END = (/** @type {number} */ id) => JSON.stringify({ Event: `${SQL}ExecutionEnd`, executionId: id, time: 5 });

/** @param {string[]} lines */
function run(lines) {
  const state = createState();
  /** @type {ParserMessage[]} */
  const emitted = [];
  for (const line of lines) dispatchLine(line, state, (m) => emitted.push(m));
  return { state, emitted };
}

describe('SQL execution plans', () => {
  it('posts the execution without its raw plan and still resolves the plan tree', () => {
    const { emitted } = run([START(1), END(1)]);
    const sql = emitted.find((m) => m.type === 'sql');
    expect(sql && sql.type === 'sql' && sql.data.sparkPlanInfo).toBeNull();
    const plan = emitted.find((m) => m.type === 'sqlPlan');
    expect(plan && plan.type === 'sqlPlan' && plan.data.planTree.name).toBe('Initial');
  });

  it('gives the model the end time of an execution whose plan resolves', () => {
    const { emitted } = run([START(1), END(1)]);
    const model = emptyAppModel();
    const handlers = createModelCallbacks(model, {});
    // Structured clone, as the browser worker posts each message: nothing aliases worker state.
    for (const m of emitted) routeMessage(structuredClone(m), handlers);
    expect(model.sql.get(1)?.endTime).toBe(5);
    expect(model.sql.get(1)?.planTree?.name).toBe('Initial');
  });

  it('keeps the plan tree when an adaptive update arrives after the end', () => {
    const { state, emitted } = run([START(1), UPDATE(1, 'Mid'), END(1), UPDATE(1, 'Late')]);
    expect(emitted.at(-1)?.type).toBe('sqlPlan');
    expect(state.sqlExecutions.get(1)?.sparkPlanInfo).toBeNull();
    const model = emptyAppModel();
    const handlers = createModelCallbacks(model, {});
    for (const m of emitted) routeMessage(m, handlers);
    expect(model.sql.get(1)?.planTree?.name).toBe('Mid');
  });
});

describe('malformed job and task events', () => {
  const jobStart = (/** @type {string} */ id) => JSON.stringify({ Event: 'SparkListenerJobStart', 'Job ID': 0, 'Stage IDs': [1], Properties: { 'spark.sql.execution.id': id } });
  const stageSubmitted = JSON.stringify({ Event: 'SparkListenerStageSubmitted', 'Stage Info': { 'Stage ID': 1, 'Stage Name': 's', Details: '', 'Submission Time': 0 } });
  const taskEnd = (/** @type {object} */ info) => JSON.stringify({ Event: 'SparkListenerTaskEnd', 'Stage ID': 1, 'Task Info': { Index: 0, ...info }, 'Task Metrics': {} });

  it('ignores a SQL execution id that is not a number', () => {
    const { state } = run([jobStart('abc')]);
    expect(state.sqlExecStages.size).toBe(0);
    expect(state.stageToSqlExec.size).toBe(0);
  });

  it('keys a numeric SQL execution id', () => {
    expect([...run([jobStart('7')]).state.sqlExecStages.keys()]).toEqual([7]);
  });

  it('counts a task end without a launch time as skipped and records no task', () => {
    const { state } = run([stageSubmitted, taskEnd({ 'Finish Time': 1700000001100 })]);
    expect(state.skippedLines).toBe(1);
    expect(state.stages.get(1)?.taskAttempts?.size).toBe(0);
  });

  it('counts a task end without a finish time as skipped', () => {
    const { state } = run([stageSubmitted, taskEnd({ 'Launch Time': 1700000001100 })]);
    expect(state.skippedLines).toBe(1);
  });

  it('records a task end that has both times', () => {
    const { state } = run([stageSubmitted, taskEnd({ 'Launch Time': 10, 'Finish Time': 15 })]);
    expect(state.skippedLines).toBe(0);
    expect(state.stages.get(1)?.taskAttempts?.size).toBe(1);
  });
});

vi.setConfig({ testTimeout: 30_000 });
