/**
 * Response body streams: pipeTo, pipeThrough, and BYOB readers over the
 * existing byte pull-queue (buffered bodies and live channels).
 */
import test from "node:test";
import assert from "node:assert/strict";

import { AbortController, DOMException } from "./abort.js";
import { makeFetchApi, makeChannelStream, makeWritableStream } from "./fetch-api.js";

void test("BYOB reader fills the caller view and leaves the remainder queued", async () => {
  const { Response } = makeFetchApi("https://example.test/");
  const res = new Response(new Uint8Array([1, 2, 3, 4, 5, 6]));
  const body = res.body;
  assert.ok(body !== null);
  const reader = body.getReader({ mode: "byob" });
  const view = new Uint8Array(4);
  const first = await reader.read(view);
  assert.equal(first.done, false);
  assert.deepEqual([...(first.value ?? [])], [1, 2, 3, 4]);
  assert.equal(first.value?.buffer, view.buffer);
  assert.equal(first.value?.byteLength, 4);
  const second = await reader.read(new Uint8Array(8));
  assert.equal(second.done, false);
  assert.deepEqual([...(second.value ?? [])], [5, 6]);
  const third = await reader.read(new Uint8Array(2));
  assert.equal(third.done, true);
  assert.equal(third.value, undefined);
  assert.equal(res.bodyUsed, true);
  await assert.rejects(res.text(), TypeError);
  reader.releaseLock();
  await assert.rejects(body.getReader({ mode: "byob" }).read(new Uint8Array(0)), TypeError);
});

void test("live channel BYOB waits for bytes, and pipeTo writes each chunk", async () => {
  const ch = makeChannelStream();
  const reader = ch.getReader({ mode: "byob" });
  const pending = reader.read(new Uint8Array(3));
  ch.push(new Uint8Array([1, 2]));
  ch.push(new Uint8Array([3, 4, 5]));
  const filled = await pending;
  assert.deepEqual([...(filled.value ?? [])], [1, 2, 3]);
  reader.releaseLock();

  const ch2 = makeChannelStream();
  const written: number[][] = [];
  let closed = false;
  const writable = makeWritableStream({
    write(chunk: unknown) {
      written.push([...(chunk as Uint8Array)]);
    },
    close() {
      closed = true;
    },
  });
  const piping = ch2.pipeTo(writable);
  ch2.push(new Uint8Array([8]));
  ch2.push(new Uint8Array([9, 10]));
  ch2.close();
  await piping;
  assert.deepEqual(written, [[8], [9, 10]]);
  assert.equal(closed, true);
});

void test("pipeTo honors preventClose, cancel, abort, and a failing sink", async () => {
  const { Response } = makeFetchApi("https://example.test/");
  const res = new Response("hi");
  let closed = false;
  await res.body!.pipeTo(makeWritableStream({
    write() {},
    close() {
      closed = true;
    },
  }), { preventClose: true });
  assert.equal(closed, false);
  assert.equal(res.bodyUsed, true);

  const ch = makeChannelStream();
  let cancelled = false;
  ch.onCancel(() => {
    cancelled = true;
  });
  const pipe = ch.pipeTo(makeWritableStream({
    write() {
      throw new Error("sink broke");
    },
  }));
  ch.push(new Uint8Array([1]));
  await assert.rejects(pipe, /sink broke/);
  assert.equal(cancelled, true);

  const quiet = makeChannelStream();
  let quietCancel = false;
  quiet.onCancel(() => {
    quietCancel = true;
  });
  const prevented = quiet.pipeTo(makeWritableStream({
    write() {
      throw new Error("no cancel");
    },
  }), { preventCancel: true });
  quiet.push(new Uint8Array([1]));
  await assert.rejects(prevented, /no cancel/);
  assert.equal(quietCancel, false);

  const ch2 = makeChannelStream();
  let aborted = false;
  const pipe2 = ch2.pipeTo(makeWritableStream({
    write() {},
    abort() {
      aborted = true;
    },
  }));
  ch2.push(new Uint8Array([1]));
  ch2.error(new Error("source broke"));
  await assert.rejects(pipe2, /source broke/);
  assert.equal(aborted, true);

  const ch3 = makeChannelStream();
  let cancel3 = false;
  ch3.onCancel(() => {
    cancel3 = true;
  });
  const ac = new AbortController();
  const pipe3 = ch3.pipeTo(makeWritableStream({ write() {} }), { signal: ac.signal });
  ac.abort();
  await assert.rejects(pipe3, (e: unknown) => e instanceof DOMException && (e as DOMException).name === "AbortError");
  assert.equal(cancel3, true);

  const held = new Response("x").body!;
  held.getReader();
  await assert.rejects(held.pipeTo(makeWritableStream()), TypeError);
});

void test("pipeThrough runs the transform and returns its readable", async () => {
  const { Response, TransformStream } = makeFetchApi("https://example.test/");
  const res = new Response(new Uint8Array([1, 2, 3]));
  const ts = new TransformStream({
    transform(chunk: Uint8Array, controller: { enqueue(c: Uint8Array): void }) {
      const out = new Uint8Array(chunk.byteLength);
      for (let i = 0; i < chunk.byteLength; i += 1) out[i] = (chunk[i] ?? 0) + 1;
      controller.enqueue(out);
    },
  });
  const piped = res.body!.pipeThrough(ts);
  const reader = piped.getReader();
  const first = await reader.read();
  assert.deepEqual([...(first.value ?? [])], [2, 3, 4]);
  const end = await reader.read();
  assert.equal(end.done, true);
  assert.equal(res.bodyUsed, true);

  const locked = new Response("z").body!;
  locked.getReader();
  assert.throws(() => locked.pipeThrough(new TransformStream()), TypeError);
});
