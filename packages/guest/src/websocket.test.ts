import test from "node:test";
import assert from "node:assert/strict";

import { wsTlsConnectOptions } from "./websocket.js";

void test("wss TLS options default to the URL host with verification on", () => {
  const opts = wsTlsConnectOptions(new URL("wss://socket.example.test/feed"), undefined);
  assert.equal(opts["host"], "socket.example.test");
  assert.equal(opts["port"], 443);
  assert.equal(opts["servername"], "socket.example.test");
  assert.equal(opts["minVersion"], "TLSv1.2");
  assert.equal(opts["ca"], undefined, "no custom anchors ⇒ the platform roots");
  assert.equal(opts["rejectUnauthorized"], undefined, "verification stays on by default");
  assert.equal(opts["cert"], undefined);
});

void test("wss TLS options carry the certificate policy", () => {
  const opts = wsTlsConnectOptions(new URL("wss://socket.example.test:8443/feed"), {
    ca: "-----BEGIN CERTIFICATE-----private-ca",
    cert: "-----BEGIN CERTIFICATE-----client",
    key: "-----BEGIN PRIVATE KEY-----key",
    passphrase: "secret",
    rejectUnauthorized: false,
    servername: "edge.example.test",
    minVersion: "TLSv1.3",
  });
  assert.equal(opts["port"], 8443);
  assert.equal(opts["ca"], "-----BEGIN CERTIFICATE-----private-ca");
  assert.equal(opts["cert"], "-----BEGIN CERTIFICATE-----client");
  assert.equal(opts["key"], "-----BEGIN PRIVATE KEY-----key");
  assert.equal(opts["passphrase"], "secret");
  assert.equal(opts["rejectUnauthorized"], false);
  assert.equal(opts["servername"], "edge.example.test");
  assert.equal(opts["minVersion"], "TLSv1.3");
});

void test("an explicit servername and verification switch survive without other policy", () => {
  const opts = wsTlsConnectOptions(new URL("wss://10.0.0.5/socket"), {
    servername: "internal.example.test",
    rejectUnauthorized: true,
  });
  assert.equal(opts["host"], "10.0.0.5");
  assert.equal(opts["servername"], "internal.example.test");
  assert.equal(opts["rejectUnauthorized"], true);
});
