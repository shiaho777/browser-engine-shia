/**
 * multipart/form-data: FormData request bodies and Response.formData().
 */
import test from "node:test";
import assert from "node:assert/strict";

import { makeBlobClass, makeFileClass } from "./blob.js";
import { bodyToBytes, makeFetchApi, multipartBoundary, parseMultipartFormData } from "./fetch-api.js";

void test("FormData encodes text and file parts; formData() reads them back", async () => {
  const { Request, Response } = makeFetchApi("https://example.test/");
  const FileCtor = makeFileClass();
  const entries: [string, unknown][] = [
    ["title", "hello \"world\""],
    ["file", new FileCtor([Uint8Array.from([0, 255, 10])], "a.bin", { type: "application/octet-stream" })],
  ];
  const fd = {
    getBoundary: () => "----testbound",
    entries: function* (): IterableIterator<[string, unknown]> {
      yield* entries;
    },
  };
  const req = new Request("https://example.test/up", { method: "POST", body: fd });
  const ct = req.headers.get("content-type") ?? "";
  assert.match(ct, /^multipart\/form-data; boundary=/);
  const bytes = req.bodyBytes;
  assert.ok(bytes !== undefined);
  const boundary = multipartBoundary(ct);
  assert.ok(boundary !== null);
  const parts = parseMultipartFormData(bytes, boundary);
  assert.equal(parts.length, 2);
  assert.equal(parts[0]?.name, "title");
  assert.equal(new TextDecoder().decode(parts[0]?.body), "hello \"world\"");
  assert.equal(parts[1]?.filename, "a.bin");
  assert.deepEqual([...parts[1]!.body], [0, 255, 10]);

  const res = new Response(bytes, { headers: { "content-type": ct } });
  const parsed = await res.formData() as FormData;
  assert.equal(parsed.get("title"), "hello \"world\"");
  const file = parsed.get("file");
  assert.ok(file instanceof File);
  assert.equal(file.name, "a.bin");
  assert.equal(file.type, "application/octet-stream");
  assert.deepEqual([...new Uint8Array(await file.arrayBuffer())], [0, 255, 10]);
});

void test("urlencoded formData still returns fields, and a missing boundary throws", async () => {
  const { Response } = makeFetchApi("https://example.test/");
  const urlencoded = new Response("a=1&b=two", {
    headers: { "content-type": "application/x-www-form-urlencoded" },
  });
  const fields = await urlencoded.formData() as FormData;
  assert.equal(fields.get("a"), "1");
  assert.equal(fields.get("b"), "two");
  const broken = new Response("--x--", { headers: { "content-type": "multipart/form-data" } });
  await assert.rejects(broken.formData(), TypeError);
  assert.equal(bodyToBytes(new URLSearchParams("a=1")) !== null, true);
});

void test("bodyToBytes encodes a Blob as its payload bytes", () => {
  const BlobCtor = makeBlobClass();
  const blob = new BlobCtor(["ab", "c"]);
  const bytes = bodyToBytes(blob);
  assert.equal(bytes?.byteLength, blob.size);
  assert.equal(new TextDecoder().decode(bytes ?? new Uint8Array()), "abc");
  const view = new Uint8Array([0, 1, 2, 3, 4]).subarray(1, 4);
  assert.deepEqual([...(bodyToBytes(view) ?? [])], [1, 2, 3]);
});
