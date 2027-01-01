import { execFileSync, spawn } from "node:child_process";
import { createHash, X509Certificate } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const directoryVariable = "SHIA_WPT_LOCAL_TLS_DIRECTORY";
const files = (directory) => ({
  ca: join(directory, "ca.pem"),
  key: join(directory, "server.key"),
  certificate: join(directory, "server.pem"),
});

export async function runWithLocalWptTls() {
  const directory = await mkdtemp(join(tmpdir(), "shia-wpt-tls-"));
  try {
    const { certificate, ca, key } = files(directory);
    const caKey = join(directory, "ca.key");
    const signingRequest = join(directory, "server.csr");
    const extensions = join(directory, "server-extensions.cnf");
    await writeFile(extensions, [
      "basicConstraints=critical,CA:FALSE",
      "keyUsage=critical,digitalSignature,keyEncipherment",
      "extendedKeyUsage=serverAuth",
      "subjectAltName=DNS:localhost,IP:127.0.0.1",
      "",
    ].join("\n"));
    const openssl = (args) => execFileSync("openssl", args, { cwd: directory, stdio: "pipe" });
    openssl(["req", "-new", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2",
      "-subj", "/CN=Shia WPT Test CA", "-keyout", caKey, "-out", ca]);
    openssl(["req", "-new", "-newkey", "rsa:2048", "-nodes",
      "-subj", "/CN=localhost", "-keyout", key, "-out", signingRequest]);
    openssl(["x509", "-req", "-in", signingRequest, "-CA", ca, "-CAkey", caKey,
      "-CAcreateserial", "-days", "2", "-sha256", "-extfile", extensions, "-out", certificate]);
    await rm(caKey);

    return await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [...process.execArgv, ...process.argv.slice(1)], {
        env: { ...process.env, [directoryVariable]: directory, NODE_EXTRA_CA_CERTS: ca, CURL_CA_BUNDLE: ca },
        stdio: "inherit",
      });
      const interrupt = () => child.kill("SIGINT");
      const terminate = () => child.kill("SIGTERM");
      const cleanup = () => {
        process.off("SIGINT", interrupt);
        process.off("SIGTERM", terminate);
      };
      process.once("SIGINT", interrupt);
      process.once("SIGTERM", terminate);
      child.once("error", (error) => { cleanup(); reject(error); });
      child.once("close", (code, signal) => {
        cleanup();
        resolve(code ?? (signal === "SIGINT" ? 130 : 1));
      });
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

export async function localWptTls() {
  const directory = process.env[directoryVariable];
  if (directory === undefined) return null;
  const { certificate, ca, key } = files(directory);
  if (process.env.NODE_EXTRA_CA_CERTS !== ca || process.env.CURL_CA_BUNDLE !== ca) {
    throw new Error("WPT local certificate configuration is incomplete");
  }
  const leaf = new X509Certificate(await readFile(certificate));
  if (!leaf.checkHost("localhost") || !leaf.checkIP("127.0.0.1")) {
    throw new Error("WPT certificate must cover both loopback origins");
  }
  const spki = createHash("sha256").update(leaf.publicKey.export({ type: "spki", format: "der" })).digest("base64");
  return {
    spki,
    wptConfig: { type: "pregenerated", pregenerated: { host_key_path: key, host_cert_path: certificate, ca_cert_path: ca } },
  };
}
