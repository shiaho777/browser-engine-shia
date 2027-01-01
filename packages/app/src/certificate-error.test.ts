import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createBrowserNetworkStack, NetworkCertificateError, networkStackToBrowserFetch, nodeFetchNetworkStack } from "@browser-engine/guest";
import { loadPage } from "./page.js";

type Listener = ReturnType<typeof createHttpServer> | ReturnType<typeof createHttpsServer>;

async function listen(server: Listener): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  return address.port;
}

function close(server: Listener): Promise<void> {
  return new Promise((resolve, reject) => {
    server.close((error) => error === undefined ? resolve() : reject(error));
  });
}

void test("failed TLS verification blocks both HTTP transports and commits an isolated certificate error page", async (t) => {
  if (spawnSync("openssl", ["version"]).status !== 0) {
    t.skip("OpenSSL is unavailable");
    return;
  }
  const directory = mkdtempSync(join(tmpdir(), "shia-tls-test-"));
  t.after(() => rmSync(directory, { force: true, recursive: true }));
  const keyPath = join(directory, "key.pem");
  const certPath = join(directory, "cert.pem");
  const generated = spawnSync("openssl", [
    "req", "-new", "-x509", "-newkey", "rsa:2048", "-nodes",
    "-keyout", keyPath, "-out", certPath, "-days", "1", "-subj", "/CN=localhost",
    "-addext", "subjectAltName=DNS:localhost,IP:127.0.0.1",
  ], { encoding: "utf8" });
  assert.equal(generated.status, 0, generated.stderr);
  writeFileSync(join(directory, ".curlrc"), "insecure\n");

  let connections = 0;
  let unverifiedRequests = 0;
  const tlsServer = createHttpsServer({
    key: readFileSync(keyPath),
    cert: readFileSync(certPath),
  }, (_request, response) => {
    unverifiedRequests += 1;
    response.writeHead(200, { "Content-Type": "text/html" }).end("<title>Unverified content</title>");
  });
  tlsServer.on("connection", () => { connections += 1; });
  const tlsPort = await listen(tlsServer);
  t.after(() => close(tlsServer));

  const local = `https://127.0.0.1:${tlsPort}`;
  const preloaded = `http://shia-cert-fixture.app:${tlsPort}`;
  const securePreloaded = `https://shia-cert-fixture.app:${tlsPort}`;
  const redirector = createHttpServer((_request, response) => {
    response.writeHead(302, { Location: `${preloaded}/certificate` }).end();
  });
  const redirect = `http://127.0.0.1:${await listen(redirector)}/redirect`;
  t.after(() => close(redirector));

  const env = ["BROWSER_ENGINE_USE_CURL", "CURL_HOME", "NODE_TLS_REJECT_UNAUTHORIZED"] as const;
  const previous = env.map((name) => process.env[name]);
  t.after(() => {
    env.forEach((name, index) => {
      const value = previous[index];
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    });
  });
  process.env["CURL_HOME"] = directory;
  process.env["NODE_TLS_REJECT_UNAUTHORIZED"] = "0";

  const verify = (url: string, hsts: boolean) => (error: unknown): boolean =>
    error instanceof NetworkCertificateError && error.url === url && error.hsts === hsts && error.reason === "untrusted";
  const transports = spawnSync("curl", ["--version"]).status === 0 ? ["0", "1"] : ["0"];
  for (const mode of transports) {
    process.env["BROWSER_ENGINE_USE_CURL"] = mode;
    const network = createBrowserNetworkStack({
      resolveAddresses: () => Promise.resolve([{ address: "127.0.0.1", family: 4 }]),
    });
    let before = connections;
    await assert.rejects(network.request({ url: `${local}/buffered` }), verify(`${local}/buffered`, false));
    assert.equal(connections - before, 1);
    before = connections;
    await assert.rejects(network.requestStream({ url: `${local}/stream` }), verify(`${local}/stream`, false));
    assert.equal(connections - before, 1);

    const fetch = networkStackToBrowserFetch(network, local);
    await assert.rejects(fetch(`${local}/fetch`), { name: "TypeError", message: "Failed to fetch" });
    const page = await loadPage(redirect, { network });
    assert.ok(page);
    assert.equal(page.url, `${securePreloaded}/certificate`);
    assert.equal(page.title, "Certificate error");
    assert.equal(page.csp?.allowsSandbox("allow-same-origin"), false);
    assert.equal(page.runtime, undefined);
    const htmlText = [...page.dom.nodes.values()].filter((node) => node.kind === "text").map((node) => node.text).join(" ");
    assert.match(htmlText, /requires a verified HTTPS connection \(HSTS\)/);
    assert.match(htmlText, /authority Shia does not trust/);
    assert.equal(network.events.some((event) => event.url.startsWith(local) || event.url.startsWith(securePreloaded)), false);
  }
  await assert.rejects(nodeFetchNetworkStack.request({ url: `${local}/bare` }), verify(`${local}/bare`, false));
  assert.equal(unverifiedRequests, 0);
});
