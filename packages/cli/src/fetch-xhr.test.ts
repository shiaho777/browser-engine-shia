/**
 * Fetch + XMLHttpRequest (RFC 0019): guest-realm Headers/Request/Response/
 * ReadableStream classes, a fetch facade over the injected transport core
 * (virtual resources for `runScriptsOnSession`, `browserFetch`/fetchFn for
 * the real runner), and XHR built on the same fetch with spec event
 * semantics — HTTP errors complete as `load`, transport errors as `error`.
 *
 * Async guest code (await fetch / XHR events) needs the host-microtask +
 * drain pump: guest promise jobs ride the REAL queue while the virtual
 * loop's thenables/timers need drain() — the returned drain() exists for
 * exactly this.
 *
 * Built by `tsc` then run with: `node --test packages/cli/dist/*.test.js`.
 */
import test from "node:test";
import assert from "node:assert/strict";

import { FineSession } from "./fine.js";
import { runScriptsOnSession, runScriptsOnSessionReal, type EventDrivenRun, type GuestBrowserFetch } from "./event-loop.js";
import type { VirtualResource } from "./virtual-fetch.js";

const DOC = "<html><body><p>doc</p></body></html>";
const BASE = "https://x.test/app/index.html";

const RESOURCES = new Map([
  ["https://x.test/app/data.json", JSON.stringify({ a: 1, list: [1, 2] })],
  ["https://x.test/app/hello.txt", "hello world"],
  ["https://x.test/app/blob.bin", "ABCD"],
]);

/** Pump host microtasks + virtual drains until __r exists (or bound hit). */
const pump = async (r: EventDrivenRun): Promise<Record<string, unknown>> => {
  assert.equal(r.error, null);
  const sandbox = r.sandbox as Record<string, unknown>;
  for (let i = 0; i < 80 && sandbox["__r"] === undefined; i += 1) {
    await new Promise((res) => setImmediate(res));
    await r.drain?.();
  }
  return sandbox;
};

const runVirtual = async (
  src: string,
  resources: ReadonlyMap<string, VirtualResource> = RESOURCES,
): Promise<{ __r: unknown }> => {
  const s = await pump(runScriptsOnSession(new FineSession(DOC, BASE), [src], resources));
  // vm-realm arrays/objects fail cross-realm deepStrictEqual — JSON round-trip.
  return { __r: JSON.parse(JSON.stringify(s["__r"])) as unknown };
};

void test("fetch api classes are guest-realm and spec-shaped", async () => {
  const s = await runVirtual(`
    (async () => {
      const R = [];
      R.push(typeof Headers + "/" + typeof Request + "/" + typeof Response + "/" + typeof ReadableStream);
      const h = new Headers([["X-A", "1"], ["x-a", "2"], ["Set-Cookie", "a=1"], ["Set-Cookie", "b=2"]]);
      R.push(h.get("X-A"));                 // combined, case-insensitive
      R.push(h.getSetCookie().join("|"));   // set-cookie stays un-combined
      h.set("x-a", "9");
      R.push(h.get("X-A") + "/" + h.has("X-A") + "/" + h.has("x-miss"));
      h.delete("x-a");
      R.push(String(h.get("x-a")));
      __r = R;
    })().catch(e => { __r = ["ERR:" + e.message]; })
  `);
  assert.deepEqual(s["__r"], [
    "function/function/function/function",
    "1, 2",
    "a=1|b=2",
    "9/true/false",
    "null",
  ]);
});

void test("Request resolves against document base, carries method/headers/body, instanceof holds", async () => {
  const s = await runVirtual(`
    (async () => {
      const R = [];
      const r = new Request("data.json", { method: "POST", headers: { "X-H": "v" }, body: "payload" });
      R.push(r.method + "/" + r.url + "/" + r.headers.get("x-h"));
      R.push(r instanceof Request);
      const r2 = new Request(r);             // Request-from-Request inherits
      R.push(r2.method + "/" + r2.url + "/" + r2.headers.get("x-h"));
      try { new Request("x", { method: "GET", body: "nope" }); R.push("getbody:MISS"); }
      catch (e) { R.push("getbody:" + (e instanceof TypeError)); }
      try { new Request("x", { method: "TRACE" }); R.push("method:MISS"); }
      catch (e) { R.push("method:" + (e instanceof TypeError)); }
      __r = R;
    })().catch(e => { __r = ["ERR:" + e.message]; })
  `);
  assert.deepEqual(s["__r"], [
    "POST/https://x.test/app/data.json/v",
    true,
    "POST/https://x.test/app/data.json/v",
    "getbody:true",
    "method:true",
  ]);
});

void test("Response: status/ok/url/headers, body consumers, bodyUsed, clone tee", async () => {
  const s = await runVirtual(`
    (async () => {
      const R = [];
      const res = await fetch("data.json");
      R.push(res.status + "/" + res.ok + "/" + res.url.split("/").pop() + "/" + (res instanceof Response));
      R.push(JSON.stringify(await res.json()));
      R.push(String(res.bodyUsed));
      try { await res.text(); R.push("reuse:MISS"); }
      catch (e) { R.push("reuse:" + (e instanceof TypeError)); }
      const res2 = await fetch("hello.txt");
      const cl = res2.clone();
      R.push(await res2.text() + "/" + await cl.text());
      const res3 = await fetch("hello.txt");
      const buf = await res3.arrayBuffer();
      R.push(buf.byteLength + "/" + new TextDecoder().decode(buf));
      __r = R;
    })().catch(e => { __r = ["ERR:" + e.message]; })
  `);
  assert.deepEqual(s["__r"], [
    "200/true/data.json/true",
    '{"a":1,"list":[1,2]}',
    "true",
    "reuse:true",
    "hello world/hello world",
    "11/hello world",
  ]);
});

void test("Response.body is a real ReadableStream (getReader/read chunks)", async () => {
  const s = await runVirtual(`
    (async () => {
      const res = await fetch("hello.txt");
      const reader = res.body.getReader();
      const c1 = await reader.read();
      const c2 = await reader.read();
      __r = [c1.done, new TextDecoder().decode(c1.value), c2.done];
    })().catch(e => { __r = ["ERR:" + e.message]; })
  `);
  assert.deepEqual(s["__r"], [false, "hello world", true]);
});

void test("HTTP failure resolves with ok=false; network failure and abort REJECT", async () => {
  const s = await runVirtual(`
    (async () => {
      const R = [];
      const res = await fetch("missing.txt");
      R.push(res.status + "/" + res.ok + "/" + await res.text());
      const ac = new AbortController();
      ac.abort();
      try { await fetch("hello.txt", { signal: ac.signal }); R.push("abort:MISS"); }
      catch (e) { R.push("abort:" + e.name + "/" + (e instanceof DOMException)); }
      __r = R;
    })().catch(e => { __r = ["ERR:" + e.message]; })
  `);
  assert.deepEqual(s["__r"], [
    "404/false/",
    "abort:AbortError/true",
  ]);
});

void test("XHR: readyState march + load/loadend ordering, responseURL, responseText", async () => {
  const s = await runVirtual(`
    (async () => {
      const xhr = new XMLHttpRequest();
      const events = [];
      xhr.onreadystatechange = () => events.push("rs" + xhr.readyState);
      xhr.onloadstart = () => events.push("start");
      xhr.onload = () => events.push("load" + xhr.status);
      xhr.onloadend = () => events.push("end" + xhr.readyState);
      xhr.open("GET", "data.json");
      xhr.setRequestHeader("X-Test", "v");
      xhr.send();
      for (let i = 0; i < 8; i++) await new Promise(r => setTimeout(r, 0));
      __r = [events.join(","), xhr.responseURL.split("/").pop(), xhr.responseText];
    })().catch(e => { __r = ["ERR:" + e.message]; })
  `);
  const r0 = s["__r"] as [string, string, string];
  const events = r0[0];
  // rs1 (open) → rs2 (headers) → rs3 (loading) → rs4 (done) → load → loadend
  assert.ok(events.startsWith("rs1,"));
  assert.ok(events.includes("rs2"));
  assert.ok(events.includes("rs4"));
  assert.ok(events.includes("load200"));
  assert.ok(events.endsWith("end4"));
  assert.equal(r0[1], "data.json");
  assert.equal(r0[2], JSON.stringify({ a: 1, list: [1, 2] }));
});

void test("XHR: response headers readable; responseType json/arraybuffer decode", async () => {
  const s = await runVirtual(`
    (async () => {
      const R = [];
      const xhr = new XMLHttpRequest();
      xhr.open("GET", "hello.txt");
      xhr.onloadend = () => {
        R.push(xhr.getResponseHeader("content-type"));
        R.push(xhr.getAllResponseHeaders().trim().toLowerCase().includes("content-type"));
      };
      xhr.send();
      for (let i = 0; i < 8; i++) await new Promise(r => setTimeout(r, 0));
      const xhr2 = new XMLHttpRequest();
      xhr2.responseType = "json";
      xhr2.open("GET", "data.json");
      xhr2.onloadend = () => R.push(JSON.stringify(xhr2.response));
      xhr2.send();
      for (let i = 0; i < 8; i++) await new Promise(r => setTimeout(r, 0));
      const xhr3 = new XMLHttpRequest();
      xhr3.responseType = "arraybuffer";
      xhr3.open("GET", "blob.bin");
      xhr3.onloadend = () => R.push(new TextDecoder().decode(xhr3.response));
      xhr3.send();
      for (let i = 0; i < 8; i++) await new Promise(r => setTimeout(r, 0));
      __r = R;
    })().catch(e => { __r = ["ERR:" + e.message]; })
  `);
  assert.deepEqual(s["__r"], [
    "text/plain; charset=utf-8",
    true,
    '{"a":1,"list":[1,2]}',
    "ABCD",
  ]);
});

void test("XHR: responseXML parses XML and HTML documents, and stays null otherwise", async () => {
  const s = await runVirtual(`
    (async () => {
      const R = [];
      const xhr = new XMLHttpRequest();
      xhr.open("GET", "note.xml");
      xhr.overrideMimeType("text/xml");
      xhr.onload = () => {
        const doc = xhr.responseXML;
        R.push(doc === null ? "null" : doc.documentElement.tagName);
        R.push(doc === null ? "" : doc.getElementsByTagName("item").length);
        R.push(doc === null ? "" : doc.querySelector("item").getAttribute("id"));
        R.push(doc === null ? "" : doc.querySelector("item").textContent);
        R.push(xhr.responseText.startsWith("<note>") ? "text" : "notext");
      };
      xhr.send();
      for (let i = 0; i < 8; i++) await new Promise(r => setTimeout(r, 0));
      const bad = new XMLHttpRequest();
      bad.open("GET", "bad.xml");
      bad.overrideMimeType("text/xml");
      bad.onload = () => R.push(bad.responseXML === null ? "bad-null" : "bad-doc");
      bad.send();
      for (let i = 0; i < 8; i++) await new Promise(r => setTimeout(r, 0));
      const plain = new XMLHttpRequest();
      plain.open("GET", "note.xml");
      plain.onload = () => R.push(plain.responseXML === null ? "plain-null" : "plain-doc");
      plain.send();
      for (let i = 0; i < 8; i++) await new Promise(r => setTimeout(r, 0));
      const json = new XMLHttpRequest();
      json.open("GET", "data.json");
      json.responseType = "json";
      json.onload = () => {
        try { void json.responseXML; R.push("json:MISS"); }
        catch (e) { R.push("json:" + e.name); }
      };
      json.send();
      for (let i = 0; i < 8; i++) await new Promise(r => setTimeout(r, 0));
      const page = new XMLHttpRequest();
      page.open("GET", "page.html");
      page.responseType = "document";
      page.overrideMimeType("text/html");
      page.onload = () => {
        const doc = page.response;
        R.push(doc && doc.querySelector("p") ? doc.querySelector("p").textContent : "nohtml");
      };
      page.send();
      for (let i = 0; i < 8; i++) await new Promise(r => setTimeout(r, 0));
      __r = R;
    })().catch(e => { __r = ["ERR:" + e.message]; })
  `, new Map([
    ...RESOURCES,
    ["https://x.test/app/note.xml", "<note><item id=\"a\">hi</item></note>"],
    ["https://x.test/app/bad.xml", "<a></b>"],
    ["https://x.test/app/page.html", "<p>page</p>"],
  ]));
  assert.deepEqual(s["__r"], ["note", 1, "a", "hi", "text", "bad-null", "plain-null", "json:InvalidStateError", "page"]);
});

void test("XHR document parsing retains response bytes for both HTML and XML", async () => {
  const result = await runVirtual(`
    async function read(path, type, override) {
      const xhr = new XMLHttpRequest();
      xhr.open("GET", path);
      xhr.responseType = type;
      if (override) xhr.overrideMimeType(override);
      const loaded = new Promise(resolve => xhr.onload = resolve);
      xhr.send();
      await loaded;
      const doc = xhr.responseXML;
      return [doc.contentType, doc.characterSet, doc.charset, doc.inputEncoding,
        type === "document" ? doc.querySelector("p").textContent : doc.documentElement.textContent,
        type === "document" ? xhr.response === doc : xhr.responseText];
    }
    Promise.all([read("encoded.html", "document"), read("encoded.xml", ""), read("encoded.xml", "", "application/xml")])
      .then(result => __r = result)
      .catch(error => __r = error.message);
  `, new Map<string, VirtualResource>([
    ["https://x.test/app/encoded.html", {
      headers: { "content-type": "text/html" },
      body: Buffer.concat([
        Buffer.from('<!doctype html><meta charset="gbk"><p>'),
        Buffer.from([0xd6, 0xd0, 0xce, 0xc4]),
        Buffer.from("</p>"),
      ]),
    }],
    ["https://x.test/app/encoded.xml", {
      headers: { "content-type": "text/xml; charset=windows-1251" },
      body: Buffer.concat([Buffer.from("<p>"), Buffer.from([0xe6]), Buffer.from("</p>")]),
    }],
  ]));
  assert.deepEqual(result.__r, [
    ["text/html", "GBK", "GBK", "GBK", "中文", true],
    ["text/xml", "windows-1251", "windows-1251", "windows-1251", "ж", "<p>ж</p>"],
    ["application/xml", "windows-1251", "windows-1251", "windows-1251", "ж", "<p>ж</p>"],
  ]);
});

void test("XHR: HTTP 404 completes as load (not error); send() state errors are DOMExceptions", async () => {
  const s = await runVirtual(`
    (async () => {
      const R = [];
      const xhr = new XMLHttpRequest();
      xhr.open("GET", "missing.txt");
      xhr.onload = () => R.push("load" + xhr.status);
      xhr.onerror = () => R.push("error");
      xhr.send();
      for (let i = 0; i < 8; i++) await new Promise(r => setTimeout(r, 0));
      const bad = new XMLHttpRequest();
      try { bad.send(); R.push("send:MISS"); }
      catch (e) { R.push("send:" + e.name + "/" + (e instanceof DOMException)); }
      try { bad.setRequestHeader("x", "y"); R.push("hdr:MISS"); }
      catch (e) { R.push("hdr:" + e.name); }
      const sync = new XMLHttpRequest();
      try { sync.open("GET", "hello.txt", false); R.push("sync:MISS"); }
      catch (e) { R.push("sync:" + e.name); }
      __r = R;
    })().catch(e => { __r = ["ERR:" + e.message]; })
  `);
  assert.deepEqual(s["__r"], [
    "load404",
    "send:InvalidStateError/true",
    "hdr:InvalidStateError",
    "sync:InvalidAccessError",
  ]);
});

void test("XHR: abort() fires abort + resets state (and suppresses load)", async () => {
  const s = await runVirtual(
    `
    (async () => {
      const R = [];
      const xhr = new XMLHttpRequest();
      xhr.open("GET", "data.json");
      xhr.onabort = () => R.push("abort" + xhr.readyState);
      xhr.onload = () => R.push("load" + xhr.readyState); // must NOT fire post-abort
      xhr.onloadend = () => R.push("end" + xhr.readyState);
      xhr.send();
      xhr.abort();
      for (let i = 0; i < 8; i++) await new Promise(r => setTimeout(r, 0));
      __r = R;
    })().catch(e => { __r = ["ERR:" + e.message]; })
  `,
  );
  const arr = s["__r"] as unknown[];
  // abort → readyState 0, abort + loadend events, and the in-flight fetch's
  // later resolution must NOT resurrect a load/readystatechange.
  assert.deepEqual(arr, ["abort0", "end0"]);
});

void test("real runner: browserFetch receives method/headers/body; responses adapt to guest Response", async () => {
  const calls: string[] = [];
  const browserFetch: GuestBrowserFetch = (url: unknown, init?: unknown) => {
    const i = init as { method?: string; headers?: Record<string, string>; body?: unknown };
    calls.push(`${String(url)}|${i?.method ?? "?"}|${JSON.stringify(i?.headers ?? {})}`);
    const ok = String(url).endsWith("data.json");
    const body = ok ? '{"ok":true}' : "";
    return Promise.resolve({
      ok,
      status: ok ? 200 : 404,
      url: String(url),
      headers: {
        get: (n: unknown) =>
          ({ "content-type": "application/json", "x-c": "9" })[String(n).toLowerCase()] ?? null,
        has: (n: unknown) => String(n).toLowerCase() in { "content-type": 1, "x-c": 1 },
        // Enumerable so adaptResponseLike captures every header (a
        // get/has-only facade can only probe the common-name list).
        entries: function* () {
          yield ["content-type", "application/json"] as [string, string];
          yield ["x-c", "9"] as [string, string];
        },
      },
      text: () => Promise.resolve(body),
      json: () => Promise.resolve(JSON.parse(body) as unknown),
      arrayBuffer: () => Promise.resolve(new TextEncoder().encode(body).buffer),
    });
  };
  const out = await runScriptsOnSessionReal(
    new FineSession(DOC, BASE),
    [`
      (async () => {
        const R = [];
        const r = new Request("data.json", { method: "PUT", headers: { "X-H": "v" }, body: "B" });
        const res = await fetch(r);
        R.push(res.status + "/" + res.ok + "/" + (res instanceof Response));
        R.push(JSON.stringify(await res.json()) + "/" + res.headers.get("x-c"));
        const xhr = new XMLHttpRequest();
        xhr.open("POST", "data.json");
        xhr.setRequestHeader("X-Q", "1");
        xhr.onload = () => R.push("xhr:" + xhr.status + "/" + xhr.responseText);
        xhr.send("xbody");
        await new Promise(rr => setTimeout(rr, 20));
        __r = R;
      })().catch(e => { __r = ["ERR:" + e.message]; })
    `],
    undefined,
    { browserFetch },
  );
  const sandbox = out.sandbox as Record<string, unknown>;
  for (let i = 0; i < 40 && sandbox["__r"] === undefined; i += 1) {
    await out.flushAsync?.();
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.equal(out.error, null);
  assert.deepEqual(JSON.parse(JSON.stringify(sandbox["__r"])), [
    "200/true/true",
    '{"ok":true}/9',
    "xhr:200/{\"ok\":true}",
  ]);
  assert.equal(calls.length, 2);
  const [u0, m0, h0] = calls[0]!.split("|");
  assert.equal(u0, "https://x.test/app/data.json");
  assert.equal(m0, "PUT");
  assert.equal((JSON.parse(h0!) as Record<string, string>)["x-h"], "v");
  assert.equal(calls[1]!.split("|")[1], "POST");
  assert.equal((JSON.parse(calls[1]!.split("|")[2]!) as Record<string, string>)["x-q"], "1");
});

void test("real runner: transport rejection surfaces as realm TypeError", async () => {
  const browserFetch: GuestBrowserFetch = () => {
    throw new Error("socket reset");
  };
  const out = await runScriptsOnSessionReal(
    new FineSession(DOC, BASE),
    [`
      (async () => {
        try { await fetch("boom"); __r = ["MISS"]; }
        catch (e) { __r = [e.name, e instanceof TypeError, e.message]; }
      })().catch(e => { __r = ["ERR:" + e.message]; })
    `],
    undefined,
    { browserFetch },
  );
  const sandbox = out.sandbox as Record<string, unknown>;
  for (let i = 0; i < 20 && sandbox["__r"] === undefined; i += 1) {
    await out.flushAsync?.();
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.deepEqual(JSON.parse(JSON.stringify(sandbox["__r"])), ["TypeError", true, "socket reset"]);
});

void test("XHR upload progress reports the encoded body byte count", async () => {
  const s = await runVirtual(`
    (async () => {
      const R = [];
      const pack = (e) => e.loaded + "/" + e.total + "/" + e.lengthComputable;
      const xhr = new XMLHttpRequest();
      const seen = [];
      xhr.upload.onloadstart = (e) => seen.push("start:" + pack(e));
      xhr.upload.addEventListener("progress", (e) => seen.push("prog:" + pack(e)));
      xhr.upload.onload = (e) => seen.push("load:" + pack(e));
      const order = [];
      xhr.upload.onloadend = (e) => { seen.push("end:" + pack(e)); order.push("up"); };
      xhr.onload = () => order.push("xhr");
      xhr.open("POST", "data.json");
      xhr.send("你好");
      for (let i = 0; i < 8; i++) await new Promise(r => setTimeout(r, 0));
      R.push(seen.join(","));
      R.push(order.join(","));

      const xhr2 = new XMLHttpRequest();
      let view = "";
      xhr2.upload.onprogress = (e) => { view = pack(e); };
      xhr2.open("PUT", "data.json");
      const raw = new Uint8Array([9, 8, 7, 6, 5]);
      xhr2.send(raw.subarray(1, 4));
      for (let i = 0; i < 8; i++) await new Promise(r => setTimeout(r, 0));
      R.push(view);

      const xhr3 = new XMLHttpRequest();
      let buf = "";
      xhr3.upload.onload = (e) => { buf = pack(e); };
      xhr3.open("POST", "data.json");
      xhr3.send(new Uint8Array([1, 2, 3, 4]).buffer);
      for (let i = 0; i < 8; i++) await new Promise(r => setTimeout(r, 0));
      R.push(buf);

      const xhr4 = new XMLHttpRequest();
      let n = 0;
      xhr4.upload.onloadstart = () => { n += 1; };
      xhr4.open("GET", "hello.txt");
      xhr4.send("ignored");
      for (let i = 0; i < 8; i++) await new Promise(r => setTimeout(r, 0));
      R.push(String(n));

      const xhr5 = new XMLHttpRequest();
      let empty = "";
      xhr5.upload.onload = (e) => { empty = pack(e); };
      xhr5.open("POST", "data.json");
      xhr5.send("");
      for (let i = 0; i < 8; i++) await new Promise(r => setTimeout(r, 0));
      R.push(empty);

      const fd = new FormData();
      fd.append("a", "hi");
      const expect = (await new Request("data.json", { method: "POST", body: fd }).arrayBuffer()).byteLength;
      const xhr6 = new XMLHttpRequest();
      let fdProg = "";
      xhr6.upload.onprogress = (e) => { fdProg = e.loaded + "/" + e.total; };
      xhr6.open("POST", "data.json");
      xhr6.send(fd);
      for (let i = 0; i < 8; i++) await new Promise(r => setTimeout(r, 0));
      R.push(fdProg + "/" + expect);

      const blob = new Blob(["ab", "c"]);
      const xhr7 = new XMLHttpRequest();
      let blobProg = "";
      xhr7.upload.onload = (e) => { blobProg = pack(e); };
      xhr7.open("POST", "hello.txt");
      xhr7.send(blob);
      for (let i = 0; i < 8; i++) await new Promise(r => setTimeout(r, 0));
      R.push(blobProg);

      const xhr8 = new XMLHttpRequest();
      let params = "";
      xhr8.upload.onprogress = (e) => { params = pack(e); };
      xhr8.open("POST", "data.json");
      xhr8.send(new URLSearchParams("q=1"));
      for (let i = 0; i < 8; i++) await new Promise(r => setTimeout(r, 0));
      R.push(params);

      const xhr9 = new XMLHttpRequest();
      let missing = "";
      xhr9.upload.onload = (e) => { missing = pack(e); };
      xhr9.onload = () => { missing += "/" + xhr9.status; };
      xhr9.open("POST", "missing.txt");
      xhr9.send("hi");
      for (let i = 0; i < 8; i++) await new Promise(r => setTimeout(r, 0));
      R.push(missing);

      const xhr10 = new XMLHttpRequest();
      const aborted = [];
      xhr10.upload.onloadstart = (e) => aborted.push("start:" + pack(e));
      xhr10.upload.onabort = (e) => aborted.push("abort:" + pack(e));
      xhr10.upload.onloadend = (e) => aborted.push("end:" + pack(e));
      xhr10.upload.onload = () => aborted.push("load");
      xhr10.open("POST", "data.json");
      xhr10.send("abcdef");
      xhr10.abort();
      for (let i = 0; i < 4; i++) await new Promise(r => setTimeout(r, 0));
      R.push(aborted.join(","));
      __r = R;
    })().catch(e => { __r = ["ERR:" + e.message]; })
  `);
  const rows = s["__r"] as string[];
  assert.deepEqual(rows.filter((_, i) => i !== 6), [
    "start:0/6/true,prog:6/6/true,load:6/6/true,end:6/6/true",
    "up,xhr",
    "3/3/true",
    "4/4/true",
    "0",
    "0/0/false",
    "3/3/true",
    "3/3/true",
    "2/2/true/404",
    "start:0/6/true,abort:0/0/false,end:0/0/false",
  ]);
  const fdRow = rows[6];
  assert.equal(typeof fdRow, "string");
  const parts = (fdRow ?? "").split("/");
  assert.equal(parts.length, 3);
  assert.equal(parts[0], parts[1]);
  assert.equal(parts[1], parts[2]);
  assert.ok(Number(parts[0]) > "hi".length);
});

void test("XHR upload total matches the bytes the transport receives", async () => {
  let wire = -1;
  const browserFetch: GuestBrowserFetch = (url, init) => {
    const body = (init as { body?: Uint8Array } | undefined)?.body;
    wire = body === undefined ? 0 : body.byteLength;
    const text = "ok";
    return Promise.resolve({
      ok: true,
      status: 200,
      url: String(url),
      headers: {
        get: () => "text/plain",
        has: () => true,
        entries: function* () {
          yield ["content-type", "text/plain"] as [string, string];
        },
      },
      text: () => Promise.resolve(text),
      json: () => Promise.resolve(text),
      arrayBuffer: () => Promise.resolve(new TextEncoder().encode(text).buffer),
    });
  };
  const out = await runScriptsOnSessionReal(
    new FineSession(DOC, BASE),
    [`
      (async () => {
        const xhr = new XMLHttpRequest();
        let prog = null;
        xhr.upload.onprogress = (e) => { prog = [e.loaded, e.total, e.lengthComputable]; };
        xhr.onload = () => { __r = prog.concat([xhr.status]); };
        xhr.open("POST", "data.json");
        xhr.send("你好");
      })().catch(e => { __r = ["ERR:" + e.message]; })
    `],
    undefined,
    { browserFetch },
  );
  const sandbox = out.sandbox as Record<string, unknown>;
  for (let i = 0; i < 40 && sandbox["__r"] === undefined; i += 1) {
    await out.flushAsync?.();
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.equal(out.error, null);
  assert.equal(wire, 6);
  assert.deepEqual(JSON.parse(JSON.stringify(sandbox["__r"])), [6, 6, true, 200]);
});

void test("guest body: pipeTo, pipeThrough, and BYOB reader", async () => {
  const s = await runVirtual(`
    (async () => {
      const R = [];
      const res = await fetch("hello.txt");
      const reader = res.body.getReader({ mode: "byob" });
      const view = new Uint8Array(5);
      const a = await reader.read(view);
      const b = await reader.read(new Uint8Array(20));
      const c = await reader.read(new Uint8Array(1));
      R.push(new TextDecoder().decode(a.value));
      R.push(a.value.byteLength + "/" + a.value.buffer.byteLength + "/" + a.done);
      R.push(new TextDecoder().decode(b.value));
      R.push(String(b.done) + "/" + String(c.done) + "/" + String(c.value));
      R.push(String(res.bodyUsed));
      try { await res.text(); R.push("reuse:MISS"); }
      catch (e) { R.push("reuse:" + e.name); }

      const res2 = await fetch("hello.txt");
      let closed = false;
      const parts = [];
      await res2.body.pipeTo(new WritableStream({
        write(chunk) { parts.push(new TextDecoder().decode(chunk)); },
        close() { closed = true; },
      }));
      R.push(parts.join("") + "/" + closed + "/" + res2.bodyUsed);

      const res3 = await fetch("blob.bin");
      const out = res3.body.pipeThrough(new TransformStream({
        transform(chunk, controller) {
          const next = new Uint8Array(chunk.byteLength);
          for (let i = 0; i < chunk.byteLength; i++) next[i] = chunk[i] + 1;
          controller.enqueue(next);
        },
      }));
      const r = out.getReader();
      const chunk = await r.read();
      R.push(new TextDecoder().decode(chunk.value));
      R.push(String((await r.read()).done));
      __r = R;
    })().catch(e => { __r = ["ERR:" + e.name + ":" + e.message]; })
  `);
  assert.deepEqual(s["__r"], [
    "hello",
    "5/5/false",
    " world",
    "false/true/undefined",
    "true",
    "reuse:TypeError",
    "hello world/true/true",
    "BCDE",
    "true",
  ]);
});
