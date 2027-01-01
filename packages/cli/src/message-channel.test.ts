import test from "node:test";
import assert from "node:assert/strict";

import { FineSession } from "./fine.js";
import { runScriptsOnSession, type EventDrivenRun } from "./event-loop.js";
import { makeMessageChannelCtor, prepareWindowMessage, receiveWindowMessage } from "./message-channel.js";

const PAGE = "https://example.test/app.html";

async function settle(run: EventDrivenRun): Promise<void> {
  for (let i = 0; i < 20; i += 1) {
    run.drain?.();
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

void test("MessageChannel delivers a MessageEvent to the sibling port", async () => {
  const session = new FineSession("<html></html>", PAGE);
  const r = runScriptsOnSession(session, [
    `const { port1, port2 } = new MessageChannel();
     globalThis.__got = null;
     globalThis.__isEvent = false;
     globalThis.__origin = "";
     port2.onmessage = (e) => {
       __got = e.data;
       __isEvent = e instanceof MessageEvent;
       __origin = e.origin;
     };
     port1.postMessage({ hello: 1 });`,
  ]);
  assert.equal(r.error, null);
  await settle(r);
  const got = (r.sandbox as Record<string, unknown>)["__got"] as { hello: number };
  assert.equal(got.hello, 1);
  assert.equal((r.sandbox as Record<string, unknown>)["__isEvent"], true);
  assert.equal((r.sandbox as Record<string, unknown>)["__origin"], "");
});

void test("MessageChannel queues messages until the port starts", async () => {
  const session = new FineSession("<html></html>", PAGE);
  const r = runScriptsOnSession(session, [
    `const { port1, port2 } = new MessageChannel();
     globalThis.__got = [];
     port1.postMessage("early");
     setTimeout(() => {
       port2.addEventListener("message", (e) => { __got.push(e.data); });
       port2.start();
       port1.postMessage("late");
     }, 0);`,
  ]);
  assert.equal(r.error, null);
  await settle(r);
  assert.deepEqual(Array.from((r.sandbox as Record<string, unknown>)["__got"] as string[]), ["early", "late"]);
});

void test("MessageChannel: closing a port stops delivery", async () => {
  const session = new FineSession("<html></html>", PAGE);
  const r = runScriptsOnSession(session, [
    `const { port1, port2 } = new MessageChannel();
     globalThis.__got = [];
     port2.onmessage = (e) => { __got.push(e.data); };
     port1.postMessage("before");
     port1.close();
     port1.postMessage("after");`,
  ]);
  assert.equal(r.error, null);
  await settle(r);
  assert.deepEqual(Array.from((r.sandbox as Record<string, unknown>)["__got"] as string[]), ["before"]);
});

void test("MessageChannel transfers buffers and queued ports without losing graph identity", async () => {
  const session = new FineSession("<html></html>", PAGE);
  const run = runScriptsOnSession(session, [
    `const channel = new MessageChannel();
     const carried = new MessageChannel();
     const bytes = new Uint8Array([2, 4, 6]);
     const data = { bytes, map: new Map([["number", 7n]]), port: carried.port2 };
     data.self = data;
     globalThis.__got = [];
     channel.port2.onmessage = (event) => {
       const {data, ports} = event;
       __got.push([data.self === data, data.bytes instanceof Uint8Array, data.map instanceof Map,
         data.map.get("number") === 7n, data.port === ports[0], ports[0] instanceof MessagePort, Array.from(data.bytes)]);
       ports[0].onmessage = (queued) => { __got.push(queued.data); ports[0].postMessage("reply"); };
     };
     carried.port1.onmessage = (event) => { __got.push(event.data); };
     carried.port1.postMessage("queued");
     channel.port1.postMessage(data, [bytes.buffer, carried.port2]);
     globalThis.__detached = bytes.byteLength;
     const rejected = new ArrayBuffer(2);
     try { channel.port1.postMessage({fn() {}}, [rejected]); } catch (e) { globalThis.__error = e.name; }
     globalThis.__untouched = rejected.byteLength;`,
  ]);
  assert.equal(run.error, null);
  await settle(run);
  const globals = run.sandbox;
  assert.equal(globals?.["__detached"], 0);
  assert.equal(globals?.["__untouched"], 2);
  assert.equal(globals?.["__error"], "DataCloneError");
  assert.deepEqual(JSON.parse(JSON.stringify(globals?.["__got"])), [
    [true, true, true, true, true, true, [2, 4, 6]], "queued", "reply",
  ]);
});

void test("window.postMessage queues structured data from initial scripts", async () => {
  const run = runScriptsOnSession(new FineSession("<html></html>", PAGE), [
    `const blob = new Blob(["hello"], { type: "text/plain" });
     const file = new File(["world"], "note.txt", { type: "text/plain", lastModified: 42 });
     const order = [];
     globalThis.order = order;
     addEventListener("message", async ({data, source, origin}) => {
       if (data === undefined) order.push("undefined");
       else {
         const entry = [data.blob === data.alias, data.blob instanceof Blob, data.file instanceof File];
         order.push(entry);
         entry.push(await data.blob.text(), await data.file.text(),
           data.file.name, data.file.lastModified, source === window, origin);
       }
     });
     postMessage({blob, alias: blob, file}, {targetOrigin: location.origin});
     postMessage(undefined);
     postMessage("discard", "https://unrelated.test");
     queueMicrotask(() => order.push("microtask"));`,
  ]);
  assert.equal(run.error, null);
  await settle(run);
  assert.deepEqual(JSON.parse(JSON.stringify(run.sandbox?.["order"])), [
    "microtask", [true, true, true, "hello", "world", "note.txt", 42, true, "https://example.test"], "undefined",
  ]);
});

void test("a started port carries its undelivered messages and their ports when transferred", async () => {
  const tasks: (() => void)[] = [];
  const Channel = makeMessageChannelCtor({ schedule: (fn) => { tasks.push(fn); } });
  const carrier = new Channel();
  const nested = new Channel();
  const received: unknown[] = [];
  const waitForDelivery = async (): Promise<void> => {
    const deadline = Date.now() + 2_000;
    while (tasks.length === 0 && Date.now() < deadline) await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(tasks.length, 1);
  };
  try {
    carrier.port2.onmessage = () => { assert.fail("The sender's port was transferred"); };
    carrier.port1.postMessage({ name: "first", port: nested.port2 }, [nested.port2]);
    await waitForDelivery();
    const { packet } = prepareWindowMessage(carrier.port2, "*", [carrier.port2]);
    const port = receiveWindowMessage(packet, null).data as typeof carrier.port2;
    port.onmessage = (event) => {
      const data = event.data as { name: string; port: typeof carrier.port2 };
      received.push(data.name, data.port === event.ports[0]);
      data.port.postMessage("nested reply");
      data.port.close();
    };
    for (const task of tasks.splice(0)) task();
    nested.port1.onmessage = (event) => { received.push(event.data); };
    await waitForDelivery();
    for (const task of tasks.splice(0)) task();
    assert.deepEqual(received, ["first", true, "nested reply"]);
    port.close();
  } finally {
    carrier.port1.close();
    carrier.port2.close();
    nested.port1.close();
    nested.port2.close();
  }
});
