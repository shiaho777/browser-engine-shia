import vm from "node:vm";
import { readFile } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { MessageChannel, parentPort, receiveMessageOnPort, Worker, workerData } from "node:worker_threads";
import { setImmediate as nextTurn } from "node:timers/promises";

const timeout = 8000;
const sleeping = new Int32Array(new SharedArrayBuffer(4));
const sleep = milliseconds => Atomics.wait(sleeping, 0, 0, Math.max(0, Number(milliseconds)));
const monotonicNow = () => performance.now();

function waitFor(control, index, goal) {
  const deadline = performance.now() + timeout;
  while (Atomics.load(control, index) < goal) {
    const previous = Atomics.load(control, index);
    const remaining = deadline - performance.now();
    if (remaining <= 0) throw new Error("Test262 agent did not acknowledge the operation");
    Atomics.wait(control, index, previous, remaining);
  }
}

function agentGroup() {
  const workers = [];
  return {
    api: {
      start(source) {
        const { port1, port2 } = new MessageChannel();
        const control = new Int32Array(new SharedArrayBuffer(12));
        const worker = new Worker(new URL(import.meta.url), {
          workerData: { role: "agent", source: String(source), control, port: port2 },
          transferList: [port2],
        });
        const record = { worker, control, port: port1, error: undefined };
        worker.on("error", error => { record.error = error; });
        workers.push(record);
        waitFor(control, 0, 1);
      },
      broadcast(buffer, id) {
        const goals = workers.map(({ port, control }) => {
          const goal = Atomics.load(control, 2) + 1;
          port.postMessage({ buffer, id });
          Atomics.add(control, 1, 1);
          Atomics.notify(control, 1);
          return goal;
        });
        for (let index = 0; index < workers.length; index += 1) waitFor(workers[index].control, 2, goals[index]);
      },
      getReport() {
        for (const record of workers) {
          if (record.error !== undefined) throw record.error;
          const result = receiveMessageOnPort(record.port)?.message;
          if (result === undefined) continue;
          if (result.error !== undefined) throw new Error(result.error);
          return result.report;
        }
        return null;
      },
      sleep,
      monotonicNow,
    },
    async close() {
      for (const record of workers) record.port.close();
      await Promise.allSettled(workers.map(record => record.worker.terminate()));
    },
  };
}

function runAgent() {
  const { source, control, port } = workerData;
  const agent = {
    receiveBroadcast(callback) {
      for (;;) {
        const previous = Atomics.load(control, 1);
        const message = receiveMessageOnPort(port)?.message;
        if (message !== undefined) {
          Atomics.add(control, 2, 1);
          Atomics.notify(control, 2);
          callback(message.buffer, message.id);
          return;
        }
        Atomics.wait(control, 1, previous);
      }
    },
    report: value => port.postMessage({ report: String(value) }),
    sleep,
    monotonicNow,
    leaving() {},
  };
  Atomics.store(control, 0, 1);
  Atomics.notify(control, 0);
  try {
    vm.runInNewContext(source, { $262: { agent } }, { filename: "test262-agent.js" });
  } catch (error) {
    port.postMessage({ error: String(error) });
  } finally {
    port.close();
  }
}

function insideTestRoot(root, url) {
  const file = fileURLToPath(url);
  const name = relative(join(root, "test"), file);
  if (name.startsWith(".." + sep) || name === ".." || isAbsolute(name)) throw new Error("Test262 import escaped its test root");
  return file;
}

function createRealm(root, entryUrl, print, agents) {
  const sandbox = { print };
  const context = vm.createContext(sandbox);
  const global = vm.runInContext("globalThis", context);
  const modules = new Map();
  const linking = new WeakMap();
  const evaluations = new WeakMap();
  const guestError = (name, message) => new global[name](message);
  const resolveModule = (specifier, parent) => {
    try {
      const url = new URL(specifier, parent);
      insideTestRoot(root, url);
      return url.href;
    } catch {
      throw guestError("TypeError", "Unsupported Test262 module specifier");
    }
  };
  const createModule = (source, identifier) => new vm.SourceTextModule(source, {
    context, identifier,
    initializeImportMeta: meta => { meta.url = identifier; },
    importModuleDynamically: (specifier, referrer, attributes) => importModule(specifier, referrer.identifier, attributes),
  });
  const moduleFor = (specifier, parent, attributes = {}) => {
    const identifier = resolveModule(specifier, parent);
    const json = attributes.type === "json";
    if (Object.keys(attributes).some(key => key !== "type") ||
        attributes.type !== undefined && attributes.type !== "json") {
      throw guestError("TypeError", "Unsupported Test262 import attributes");
    }
    const key = identifier + (json ? "#json" : "");
    let pending = modules.get(key);
    if (pending === undefined) {
      pending = (async () => {
        let source;
        try { source = await readFile(insideTestRoot(root, identifier), "utf8"); }
        catch { throw guestError("TypeError", "Test262 module was not found"); }
        if (!json) return createModule(source, identifier);
        const value = global.JSON.parse(source);
        return new vm.SyntheticModule(["default"], function () { this.setExport("default", value); }, { context, identifier });
      })();
      modules.set(key, pending);
    }
    return pending;
  };
  const linkModule = async module => {
    let pending = linking.get(module);
    if (pending === undefined && module.status === "unlinked") {
      pending = module.link((specifier, referrer, extra) => moduleFor(specifier, referrer.identifier, extra.attributes));
      linking.set(module, pending);
    }
    await pending;
  };
  const evaluateModule = async module => {
    await linkModule(module);
    let pending = evaluations.get(module);
    if (pending === undefined && module.status === "linked") {
      pending = module.evaluate({ timeout });
      evaluations.set(module, pending);
    }
    await pending;
    if (module.status === "errored") throw module.error;
  };
  async function importModule(specifier, parent, attributes) {
    const module = await moduleFor(specifier, parent, attributes);
    await evaluateModule(module);
    return module;
  }
  const scriptOptions = filename => ({
    filename,
    importModuleDynamically: (specifier, _script, attributes) => importModule(specifier, entryUrl, attributes),
  });
  const evaluateScript = (source, filename = "test262-eval.js") => vm.runInContext(source, context, {
    ...scriptOptions(filename), timeout,
  });
  const api = {
    global,
    createRealm: () => createRealm(root, entryUrl, print, agents).api,
    evalScript: source => evaluateScript(String(source)),
    detachArrayBuffer(buffer) {
      const getter = Object.getOwnPropertyDescriptor(ArrayBuffer.prototype, "detached")?.get;
      if (getter?.call(buffer) === true) return;
      structuredClone(buffer, { transfer: [buffer] });
    },
    gc: () => globalThis.gc(),
    agent: agents.api,
  };
  sandbox.$262 = api;
  return {
    api, context, global, evaluateScript,
    compileScript: source => new vm.Script(source, scriptOptions(fileURLToPath(entryUrl))),
    compileModule(source) {
      const module = createModule(source, entryUrl);
      modules.set(entryUrl, Promise.resolve(module));
      return module;
    },
    linkModule, evaluateModule,
  };
}

function errorName(error) {
  try { return error?.constructor?.name ?? typeof error; } catch { return typeof error; }
}

async function executeCase(root, test) {
  const { flags, includes, negative, features = [] } = test.attrs;
  if (flags.CanBlockIsFalse) return { status: "inapplicable", message: "Node agents can block" };
  if (features.includes("IsHTMLDDA")) return { status: "inapplicable", message: "Node has no HTMLDDA object" };
  const agents = agentGroup();
  let completion;
  const done = new Promise(resolve => { completion = resolve; });
  let asynchronousError;
  let rejected = false;
  const onRejection = reason => { rejected = true; asynchronousError = reason; completion({ error: reason }); };
  process.on("unhandledRejection", onRejection);
  let timer;
  let phase = "harness";
  try {
    const entryUrl = pathToFileURL(resolve(root, test.file)).href;
    const realm = createRealm(root, entryUrl, value => {
      const message = String(value);
      if (message === "Test262:AsyncTestComplete") completion({});
      else if (message.startsWith("Test262:AsyncTestFailure:")) completion({ failure: message });
    }, agents);
    if (!flags.raw) {
      const files = [...new Set(["assert.js", "sta.js", ...includes, ...(flags.async ? ["doneprintHandle.js"] : [])])];
      for (const name of files) {
        const harnessRoot = join(root, "harness");
        const filename = resolve(harnessRoot, name);
        const inside = relative(harnessRoot, filename);
        if (inside === "" || inside === ".." || inside.startsWith(".." + sep) || isAbsolute(inside)) {
          throw new Error("Invalid Test262 harness include");
        }
        realm.evaluateScript(await readFile(filename, "utf8"), name);
      }
    }
    let source = await readFile(insideTestRoot(root, entryUrl), "utf8");
    if (test.scenario === "strict mode") source = '"use strict";\n' + source;
    phase = "parse";
    if (flags.module) {
      const module = realm.compileModule(source);
      phase = "resolution";
      await realm.linkModule(module);
      phase = "runtime";
      await realm.evaluateModule(module);
    } else {
      const script = realm.compileScript(source);
      phase = "runtime";
      script.runInContext(realm.context, { timeout });
    }
    if (flags.async) {
      const result = await Promise.race([done, new Promise(resolve => {
        timer = setTimeout(() => resolve({ timeout: true }), timeout);
      })]);
      if (result.timeout) return { status: "execution-error", message: "Test262 async completion timed out" };
      if ("error" in result) throw result.error;
      if ("failure" in result) return { status: "fail", message: result.failure };
    }
    await nextTurn();
    if (rejected) throw asynchronousError;
    return negative === undefined ? { status: "pass" } :
      { status: "fail", message: `Expected ${negative.type} in ${negative.phase}` };
  } catch (error) {
    if (error?.code === "ERR_SCRIPT_EXECUTION_TIMEOUT" || phase === "harness") {
      return { status: "execution-error", phase, message: String(error).slice(0, 1500) };
    }
    const expectedPhase = negative?.phase === "early" ? "parse" : negative?.phase;
    if (negative !== undefined && expectedPhase === phase && errorName(error) === negative.type) return { status: "pass" };
    return { status: "fail", phase, message: String(error).slice(0, 1500) };
  } finally {
    clearTimeout(timer);
    process.removeListener("unhandledRejection", onRejection);
    await agents.close();
  }
}

if (workerData?.role === "agent") {
  runAgent();
} else {
  parentPort.on("message", async test => {
    const result = await executeCase(workerData.root, test);
    parentPort.postMessage(result);
  });
}
