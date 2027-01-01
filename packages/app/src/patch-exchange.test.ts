import assert from "node:assert/strict";
import { test } from "node:test";
import { scrollPacket } from "./surface-patch.js";
import { consumePatch, releasePatch, windowPatch, PatchWriter, type MappedPatch } from "./patch-exchange.js";

void test("pending patches survive tab close and slot recycling cannot rewrite displayed pixels", () => {
  const region = new SharedArrayBuffer(4 << 20);
  const writer = new PatchWriter(region);
  const owner = {};
  const sent: MappedPatch[] = [];
  function publish(tab: object, id: number): void {
    const pixels = writer.reserve(tab, 65536)!;
    pixels.fill(id);
    assert(writer.publish(tab, id, { kind: "surfaceReply", generation: String(id), frameRev: id, pixels,
      width: 800, height: 600, patch: true, compression: 0, journey: null }, packet => sent.push(packet)));
  }
  assert.equal(writer.reserve(owner, 1 << 20), undefined);
  for (let id = 1; id <= 4; id++) publish(owner, id);
  writer.release(owner);
  assert.equal(writer.reserve({}, 65536), undefined);
  const first = sent[0]!;
  assert.throws(() => consumePatch(region, { ...first, slot: 4 }), /Invalid/);
  assert.throws(() => consumePatch(region, { ...first, length: 1 << 20 }), /Invalid/);
  const saved = consumePatch(region, first);
  publish({}, 5);
  assert.throws(() => consumePatch(region, first), /Expired/);
  assert.equal(consumePatch(region, sent[4]!).pixels![0], 5);
  assert(saved.pixels?.every(v => v === 1));
  assert(writer.reserve(owner, 65536));
  writer.release(owner);
  assert(writer.reserve({}, 65536));
});

void test("window leases pin rows and freeze control data through acknowledgement", () => {
  const region = new SharedArrayBuffer(4 << 20);
  const writer = new PatchWriter(region), owner = {};
  const { packet, pixels } = scrollPacket([[0, 585, 800, 15]], 48000, 15, size => writer.reserve(owner, size));
  pixels.fill(73);
  const messages: MappedPatch[] = [];
  writer.publish(owner, 9, { kind: "surfaceReply", generation: "new", frameRev: 10, pixels: packet,
    width: 800, height: 600, patch: true, compression: 0, journey: null }, value => messages.push(value));
  const view = consumePatch(region, messages[0]!, () => 8).pixels!;
  const lease = windowPatch(view, 7, 800, 600)!;
  assert.equal(view.buffer, region);
  assert.equal(view[40], 73);
  assert.equal(lease.control.length, 48);
  assert.equal(lease.control.readUInt32LE(8), 7);
  assert.equal(lease.control.readUInt32LE(36), 585);
  packet.writeUInt32LE(800, 28);
  assert.equal(lease.control.readUInt32LE(36), 585);
  assert.throws(() => windowPatch(view, 7, 800, 600), /rectangle/);
  writer.release(owner);
  assert.notEqual(writer.reserve(owner, 48040)?.byteOffset, packet.byteOffset);
  releasePatch(view);
  assert.equal(writer.reserve(owner, 48040)?.byteOffset, packet.byteOffset);
  releasePatch(view);
  assert.equal(windowPatch(view, 7, 800, 600), undefined);
});

void test("mapped full frames have independent ownership and exact image dimensions", () => {
  const region = new SharedArrayBuffer(20 << 20);
  const writer = new PatchWriter(region), owner = {};
  const pixels = writer.reserveFrame(owner, 800 * 600 * 4)!;
  assert(pixels && writer.reserve(owner, 50000));
  const sent: MappedPatch[] = [];
  writer.publish(owner, 1, { kind: "surfaceReply", generation: "first", frameRev: 1, pixels,
    width: 800, height: 600, patch: false, compression: 0, journey: null }, packet => sent.push(packet));
  assert.throws(() => consumePatch(region, { ...sent[0]!, width: 799 }), /Invalid/);
  const reply = consumePatch(region, sent[0]!, () => 7);
  assert(!reply.patch && reply.pixels?.buffer === region);
  assert.equal(windowPatch(reply.pixels, 0, 800, 600)?.control.length, 8);
  assert.equal(writer.reserveFrame(owner, pixels.length), undefined);
  releasePatch(reply.pixels);
  assert(writer.reserveFrame(owner, pixels.length));
});

void test("single lines and wide row patches map without aliasing an in-flight full frame", () => {
  const region = new SharedArrayBuffer(20 << 20);
  const writer = new PatchWriter(region), owner = {};
  const sent: MappedPatch[] = [];
  const draw = (rows: number) => scrollPacket([[0, 1080 - rows, 1920, rows]], 7680 * rows, rows, n => writer.reserve(owner, n));
  const full = writer.reserveFrame(owner, 1920 * 1080 * 4)!;
  assert.equal(writer.reserve(owner, 150 * 7680 + 40), undefined);
  writer.cancel(owner, full);
  for (const rows of [150, 1]) {
    const { packet, pixels } = draw(rows);
    assert.equal(packet.buffer, region);
    pixels.fill(rows);
    writer.publish(owner, rows, { kind: "surfaceReply", generation: String(rows), frameRev: rows, pixels: packet,
      width: 1920, height: 1080, patch: true, compression: 0, journey: null }, value => sent.push(value));
  }
  assert.throws(() => consumePatch(region, { ...sent[0]!, full: true }), /Invalid/);
  for (const descriptor of sent.reverse()) {
    const view = consumePatch(region, descriptor, () => 7).pixels!;
    assert.equal(view.at(-1), descriptor.id);
    assert.equal(windowPatch(view, 1, 1920, 1080)?.control.length, 48);
    assert.equal(writer.reserveFrame(owner, full.length), undefined);
    releasePatch(view);
  }
  assert(writer.reserveFrame(owner, full.length));
});
