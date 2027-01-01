import vm from "node:vm";
import type { CspContext } from "./csp.js";
import type { FetchFn } from "./loader.js";
import type { NavigationDocument } from "./event-loop.js";
import { runInDocument } from "./document-execution.js";

class ModuleMap {
  readonly modules = new Map<string, Promise<vm.SourceTextModule>>();
  readonly evaluations = new WeakMap<vm.SourceTextModule, Promise<unknown>>();
  readonly links = new WeakMap<vm.SourceTextModule, Promise<void>>();
  linking = Promise.resolve();
}

const realms = new WeakMap<vm.Context, ModuleMap>();

export function moduleGraph(context: vm.Context, fetchSource: FetchFn, csp: CspContext | null,
  active: () => boolean, owner?: NavigationDocument, maxModules = 250) {
  const graph = realms.get(context) ?? new ModuleMap();
  realms.set(context, graph);
  const sources = new Map<string, string>();
  const importedUrls: string[] = [];
  const decoder = new TextDecoder();
  const ScriptTypeError = vm.runInContext("TypeError", context) as typeof TypeError;

  function check() {
    if (!active()) throw new Error("Module document inactive");
  }

  function compile(url: string, source: string): vm.SourceTextModule {
    check();
    return new vm.SourceTextModule(source, {
      identifier: url, context,
      initializeImportMeta(meta) { meta.url = url; },
      importModuleDynamically: specifier => importFrom(specifier, url),
    });
  }

  async function load(url: string): Promise<vm.SourceTextModule> {
    const supplied = sources.get(url);
    if (supplied !== undefined) {
      sources.delete(url);
      return compile(url, supplied);
    }
    const gated = csp?.gateSubresourceUrl(url);
    if (gated?.blocked || csp && !csp.check("script", gated?.url ?? url).allowed) throw new TypeError("Module blocked by script policy");
    const target = gated?.url ?? url;
    const address = new URL(target);
    if (address.protocol === "data:") {
      const data = target.slice(5).split("#", 1)[0]!;
      const comma = data.indexOf(",");
      const mime = data.slice(0, comma);
      if (comma < 0 || !/^(?:application|text)\/(?:java|ecma)script(?:;|$)/i.test(mime)) throw new TypeError("Invalid module MIME type");
      const content = decodeURIComponent(data.slice(comma + 1));
      return compile(target, /;base64$/i.test(mime) ? Buffer.from(content, "base64").toString("utf8") : content);
    }
    if (!["https:", "http:", "blob:"].includes(address.protocol)) throw new TypeError("Unsupported module protocol");
    const bytes = await fetchSource(target);
    if (bytes === undefined) throw new TypeError("Module not found: " + target);
    importedUrls.push(target);
    return compile(target, decoder.decode(bytes));
  }

  function moduleFor(url: string, supplied?: string | (() => Promise<string>)): Promise<vm.SourceTextModule> {
    check();
    const existing = graph.modules.get(url);
    if (existing) return existing;
    if (graph.modules.size >= maxModules) throw new Error("Module graph limit reached");
    const job = supplied === undefined ? load(url) : typeof supplied === "string"
      ? Promise.resolve(compile(url, supplied)) : Promise.resolve().then(supplied).then(code => compile(url, code));
    graph.modules.set(url, job);
    return job;
  }

  function resolve(specifier: string, base: string): Promise<vm.SourceTextModule> {
    if (!/^(?:\.\.?\/|\/|https?:|blob:|data:)/i.test(specifier)) throw new TypeError("Unsupported module specifier " + specifier);
    return moduleFor(new URL(specifier, base).href);
  }

  function linkModule(module: vm.SourceTextModule): Promise<void> {
    let job = graph.links.get(module);
    if (!job) {
      job = graph.linking.then(async () => {
        check();
        if (module.status === "unlinked") await module.link((specifier, parent) => resolve(specifier, parent.identifier));
        if (module.status === "errored") throw module.error;
      });
      graph.links.set(module, job);
      graph.linking = job.catch(() => undefined);
    }
    return job;
  }

  function evaluateModule(module: vm.SourceTextModule): Promise<unknown> {
    check();
    let evaluated = graph.evaluations.get(module);
    if (!evaluated) {
      evaluated = runInDocument(owner, () => module.evaluate({ timeout: 2000 }));
      graph.evaluations.set(module, evaluated);
    }
    return evaluated;
  }

  async function execute(module: vm.SourceTextModule): Promise<vm.SourceTextModule> {
    await linkModule(module);
    await evaluateModule(module);
    check();
    return module;
  }

  async function importFrom(specifier: string, base: string) {
    try {
      return await execute(await resolve(specifier, base));
    } catch (error) {
      if (error instanceof Error) throw new ScriptTypeError(error.message);
      throw error;
    }
  }

  return { sources, importedUrls, moduleFor, compile, execute, importFrom, linkModule, evaluateModule, moduleCache: graph.modules };
}
