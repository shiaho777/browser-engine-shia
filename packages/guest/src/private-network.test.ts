import assert from "node:assert/strict";
import { test } from "node:test";
import { createBrowserNetworkStack } from "./network.js";
import { addressSpaceForIp, resolveNetworkPeer } from "./private-network.js";

void test("private network address classification includes mapped IPv6 and link-local ranges", async () => {
  for (const address of ["127.5.0.1", "::1", "::ffff:7f00:1", "198.18.1.1", "0.0.0.0"]) {
    assert.equal(addressSpaceForIp(address), "local");
  }
  for (const address of ["10.7.3.2", "192.168.0.2", "100.64.0.1", "169.254.10.5", "fd00::7", "fe80::1%en0"]) {
    assert.equal(addressSpaceForIp(address), "private");
  }
  assert.equal(addressSpaceForIp("2001:db8::42"), "public");
  assert.deepEqual(await resolveNetworkPeer(new URL("https://fixture.example/"), () => Promise.resolve([
    { address: "192.0.2.1", family: 4 }, { address: "127.0.0.1", family: 4 }, { address: "2001:db8::42", family: 6 },
  ])), { addressSpace: "public", addresses: [{ address: "192.0.2.1", family: 4 }, { address: "2001:db8::42", family: 6 }] });
});

void test("PNA blocks insecure clients before any wire request and preserves same-space fetches", async () => {
  const calls: string[] = [];
  const network = createBrowserNetworkStack({
    resolveAddresses: (host) => Promise.resolve([{ address: host === "lan.example" ? "192.168.1.8" : "192.0.2.1", family: 4 }]),
    transport: ({ url, method }) => {
      calls.push(`${method} ${url}`);
      return Promise.resolve({ status: 200, headers: {}, body: new Uint8Array() });
    },
  });
  await assert.rejects(network.request({
    url: "http://lan.example/probe", initiator: "http://site.example/", mode: "no-cors",
  }), /private-network: insecure context/);
  assert.deepEqual(calls, []);
  const same = await network.request({
    url: "http://lan.example/probe", initiator: "http://lan.example/", initiatorAddressSpace: "private", mode: "no-cors",
  });
  assert.equal(same.addressSpace, "private");
  assert.deepEqual(calls, ["GET http://lan.example/probe"]);
});

void test("a caller-provided address resolver reclassifies each request before transport", async () => {
  let address = "192.0.2.2";
  let requests = 0;
  const network = createBrowserNetworkStack({
    resolveAddresses: () => Promise.resolve([{ address, family: 4 }]),
    transport: () => {
      requests += 1;
      return Promise.resolve({ status: 200, headers: { "cache-control": "no-store" }, body: new Uint8Array() });
    },
  });
  const request = { url: "http://device.example/resource", initiator: "http://site.example/", mode: "no-cors" as const };
  await network.request(request);
  address = "127.0.0.1";
  await assert.rejects(network.request(request), /private-network: insecure context/);
  assert.equal(requests, 1);
});
