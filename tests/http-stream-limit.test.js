'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createHttpAdapter } = require('../src/http');
const { MAX_REQUEST_BYTES } = require('../src/input');

function setup(chunks, cancel) {
  let reads = 0, handled = 0;
  const stream = new ReadableStream({
    pull(controller) {
      if (reads === chunks.length) controller.close();
      else controller.enqueue(chunks[reads++]);
    },
    cancel,
  }, { highWaterMark: 0 });
  const request = Object.assign(new Request('https://example.test/api/jobs', {
    method: 'POST', body: stream, duplex: 'half',
  }), { params: { path: 'jobs' } });
  const adapter = createHttpAdapter({
    authenticate: async () => ({ tid: 'directory', oid: 'principal' }),
    handler: async (event) => {
      handled++;
      return { statusCode: 202, headers: {}, body: String(Buffer.byteLength(event.body)) };
    },
    logger: { error() {} },
  });
  return { stream, run: () => adapter(request), reads: () => reads, handled: () => handled };
}

const chunk = (length) => new Uint8Array(length).fill(97);
test('oversized body retains 413 when upstream cancellation rejects', async () => {
  let cancelled = 0;
  const f = setup([chunk(MAX_REQUEST_BYTES), chunk(1), chunk(1)], async () => {
    cancelled++;
    throw new Error('stream cleanup failed');
  });
  const response = await f.run();
  assert.equal(response.status, 413);
  assert.equal(response.jsonBody.code, 'REQUEST_TOO_LARGE');
  assert.equal(cancelled, 1);
  assert.equal(f.reads(), 2);
  assert.equal(f.handled(), 0);
  assert.equal(f.stream.locked, false);
});

test('oversized body returns 413 without waiting for upstream cancellation', async () => {
  let finishCancellation, cancelled = 0, returned = false;
  const f = setup([chunk(MAX_REQUEST_BYTES + 1), chunk(1)], () => {
    cancelled++;
    return new Promise((resolve) => { finishCancellation = resolve; });
  });
  const pending = f.run().then((value) => { returned = true; return value; });
  try {
    // No timer race: drain the current turn, including all queued stream microtasks.
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(cancelled, 1);
    assert.equal(returned, true);
    assert.equal((await pending).status, 413);
    assert.equal(f.reads(), 1);
    assert.equal(f.handled(), 0);
    assert.equal(f.stream.locked, false);
  } finally {
    finishCancellation?.();
    await pending;
  }
});

test('exactly 1 MiB reaches the handler without cancelling', async () => {
  let cancelled = 0;
  const f = setup([chunk(MAX_REQUEST_BYTES - 1), chunk(1)], () => { cancelled++; });
  const response = await f.run();
  assert.equal(response.status, 202);
  assert.equal(response.body, String(MAX_REQUEST_BYTES));
  assert.equal(f.handled(), 1);
  assert.equal(cancelled, 0);
});
