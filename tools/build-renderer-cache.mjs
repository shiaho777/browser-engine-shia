import { execFileSync, spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { release } from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import { once } from "node:events";

const packages = fileURLToPath(new URL("../packages", import.meta.url));
const dist = join(packages, "app/dist");
const entry = join(dist, "webcontent-worker.js");
const bundle = join(dist, "renderer-engine.js");
const desktop = join(dist, "desktop-engine.js");
const services = {
  "renderer-control": "./renderer-host.js",
  "renderer-wire": "./network-service.js",
};
const linked = Object.keys(services).map(name => join(dist, name + ".js"));
const directory = join(dist, "renderer-cache");
const stamp = join(directory, process.version + "-" + process.arch + ".ready");
const memoryMode = join(directory, "memory-mode.json");
const manifest = join(directory, "renderer-parts.json");
const partName = /^renderer-part-[A-Z0-9]{8}\.js$/;
const modified = path => statSync(path, { throwIfNoEntry: false })?.mtimeMs ?? 0;
const compileHome = fileURLToPath(new URL("./compile-home.mjs", import.meta.url));
const latest = Math.max(modified(compileHome), modified(fileURLToPath(import.meta.url)), modified(entry), modified(join(packages, "../package-lock.json")),
  ...readdirSync(packages).map(name => modified(join(packages, name, "tsconfig.tsbuildinfo"))));
const local = path => "./" + relative(dist, path).split(sep).join("/");

function completeParts() {
  try {
    const parts = JSON.parse(readFileSync(manifest, "utf8"));
    if (["linux", "darwin"].includes(process.platform) &&
        (!existsSync(join(directory, "home-program.h")) || ![1, 2].every(scale => existsSync(join(directory, "home-" + scale + ".bin"))))) return false;
    return modified(desktop) >= latest && linked.every(path => modified(path) >= latest) && Array.isArray(parts) && parts.length > 0 && parts.every(name =>
      typeof name === "string" && partName.test(name) && existsSync(join(dist, name)));
  } catch {
    return false;
  }
}

const supported = existsSync(entry) && Number(process.versions.node.split(".")[0]) >= 24;
const flags = supported ? (await import(pathToFileURL(join(dist, "renderer-memory.js")).href)).rendererMemoryFlags() : [];
if (supported && (modified(stamp) < latest || modified(bundle) < latest || !completeParts() ||
    !existsSync(memoryMode) || readFileSync(memoryMode, "utf8") !== JSON.stringify(flags))) {
  mkdirSync(directory, { recursive: true });
  const { default: ts } = await import("typescript");
  const initialFunctions = new Map([
    ["cascade/dist/index.js", new Set(["cascadeWithIndex", "selectWinners", "chooseDeclarationWinners",
      "mapLogicalWinners", "emitRuleCandidates", "parseSpecified", "declarationSignature", "registerTemplate"])],
    ["cascade/dist/rule-index.js", new Set(["compileIndex", "collectCandidates"])],
    ["css-parser/dist/index.js", new Set(["parseDecodedCss", "parseRulesWithLayers", "parseDeclarations"])],
    ["html-parser/dist/index.js", new Set(["parseDecodedHtml", "tokenize", "tokenizeStartTag", "buildTree", "freezeTree"])],
    ["layout/dist/index.js", new Set(["layoutPass"])],
  ]);
  const layoutFunctions = new Set(["layoutNode", "beginNode", "blockSteps", "layoutBlock", "layoutInlineRun", "layoutInline", "flatMembers",
    "fitFlatLine", "inlineFields", "layoutFlex", "prepareInline", "layoutNodeOf", "contentChildren"]);
  function compileInitialFunctions(path, source) {
    const names = initialFunctions.get(relative(packages, path).split(sep).join("/"));
    if (!names) return source;
    const file = ts.createSourceFile(path, source, ts.ScriptTarget.ESNext, false, ts.ScriptKind.JS);
    const rewrite = (scope, selected, start, end) => {
      const declarations = [];
      const rest = [];
      let cursor = start;
      for (const statement of scope.statements) {
        if (!ts.isFunctionDeclaration(statement) || !statement.name || statement.modifiers?.length ||
            !statement.body || !selected.has(statement.name.text)) continue;
        const name = statement.name.text;
        const from = statement.getStart(file);
        rest.push(source.slice(cursor, from));
        const body = statement.body;
        const text = name === "layoutPass"
          ? source.slice(from, body.getStart(file) + 1) + rewrite(body, layoutFunctions, body.getStart(file) + 1, body.end - 1) + "}"
          : source.slice(from, statement.end);
        declarations.push("var " + name + " = (" + text + ");");
        cursor = statement.end;
      }
      return declarations.join("\n") + "\n" + rest.join("") + source.slice(cursor, end);
    };
    return rewrite(file, names, 0, source.length);
  }
  const config = {
    absWorkingDir: dist,
    bundle: true, platform: "node", format: "esm", target: "node24", keepNames: true,
    write: false, outdir: dist,
    legalComments: "none", minifyWhitespace: true, minifyIdentifiers: true, lineLimit: 2048,
    plugins: [{
      name: "engine-paths",
      setup(builder) {
        builder.onResolve({ filter: /^[^./]/ }, args =>
          args.path.startsWith("@browser-engine/") && args.path !== "@browser-engine/cli/renderer-fonts" ? undefined : { path: args.path, external: true });
        builder.onResolve({ filter: /(?:\.[cm]js|\/(?:woff2|renderer-fonts|event-system|data-transfer|blob)\.js)$/ }, args =>
          ({ path: local(resolve(args.resolveDir, args.path)), external: true }));
        builder.onLoad({ filter: /\.js$/ }, args => {
          if (!args.path.startsWith(packages + sep)) throw new Error("Unexpected renderer dependency " + args.path);
          if (dirname(args.path) === dist) return;
          const contents = compileInitialFunctions(args.path, readFileSync(args.path, "utf8"));
          if (!contents.includes("import.meta.url")) return { contents };
          const base = "new URL(" + JSON.stringify(local(args.path)) + ", import.meta.url).href";
          return { contents: contents.replaceAll("import.meta.url", base) };
        });
      },
    }],
  };
  const [result, endpoints] = await Promise.all([
    build({ ...config, entryNames: "renderer-engine", splitting: true, chunkNames: "renderer-part-[hash]",
      stdin: { resolveDir: dist, contents: `
        import { workerData } from "node:worker_threads";
        export { startGroupPage } from "./webcontent-worker.js";
        if (workerData?.frameRenderer) await import("./oopif-worker.js");
      ` },
    }),
    build({ ...config, entryPoints: { ...services, "desktop-engine": "./native-desktop.js" } }),
  ]);
  const temporary = bundle + "." + process.pid + ".tmp";
  const scripts = new Map([...result.outputFiles, ...endpoints.outputFiles].map(file => [file.path, file.contents]));
  if (!scripts.has(bundle) || !scripts.has(desktop) || !linked.every(path => scripts.has(path))) throw new Error("Renderer entry missing");
  const env = { ...process.env, NODE_COMPILE_CACHE: directory, NODE_COMPILE_CACHE_PORTABLE: "1" };
  delete env.NODE_DISABLE_COMPILE_CACHE;
  delete env.NODE_OPTIONS;
  try {
    rmSync(stamp, { force: true });
    for (const [path, contents] of scripts) {
      if (path === bundle || path !== desktop && !linked.includes(path) && existsSync(path) && readFileSync(path).equals(contents)) continue;
      writeFileSync(temporary, contents);
      renameSync(temporary, path);
    }
    writeFileSync(temporary, scripts.get(bundle));
    renameSync(temporary, bundle);
    writeFileSync(temporary, JSON.stringify([...scripts.keys()].map(path => relative(dist, path)).filter(name => partName.test(name))));
    renameSync(temporary, manifest);
    if (process.platform === "darwin") {
      const { systemFontIndex } = await import(pathToFileURL(join(packages, "cli/dist/font-index.js")).href);
      const fonts = [...systemFontIndex(true)];
      const index = join(directory, "system-fonts-v1.json");
      writeFileSync(temporary, JSON.stringify({ release: release(), fonts }));
      renameSync(temporary, index);
    }
    execFileSync(process.execPath, ["--experimental-vm-modules", "--input-type=module", "-e",
      "import { flushCompileCache } from 'node:module'; const [, network] = await Promise.all(process.argv.slice(1).map(url => import(url))); network.prepareHttpClient(true); flushCompileCache();",
      pathToFileURL(bundle).href, pathToFileURL(join(packages, "guest/dist/network-wire-worker.js")).href, pathToFileURL(desktop).href], { env, stdio: "inherit" });
    if (flags.length) {
      execFileSync(process.execPath, [...flags, "--experimental-vm-modules", "--input-type=module", "-e",
        "import { flushCompileCache } from 'node:module'; await import(process.argv[1]); flushCompileCache();",
        pathToFileURL(bundle).href], { env, stdio: "inherit" });
    }
    for (const path of linked) {
      const args = path === linked[0] ? flags : [];
      const child = spawn(process.execPath, [...args, "--experimental-vm-modules", "--input-type=module", "-e",
        "import { flushCompileCache } from 'node:module'; await import(process.argv[1]); flushCompileCache(); process.disconnect();",
        pathToFileURL(path).href], { env: { ...env, SHIA_RENDERER_CHILD: "1" }, stdio: ["ignore", "inherit", "inherit", "ipc"], timeout: 30000 });
      const [code] = await once(child, "close");
      if (code !== 0) throw new Error("Failed to prepare " + path);
    }
  } finally {
    rmSync(temporary, { force: true });
  }
  for (const sub of readdirSync(directory, { withFileTypes: true })) {
    if (!sub.isDirectory() || !sub.name.startsWith(process.version + "-" + process.arch + "-")) continue;
    const path = join(directory, sub.name);
    chmodSync(path, 0o755);
    for (const file of readdirSync(path, { withFileTypes: true })) {
      if (file.isFile()) chmodSync(join(path, file.name), 0o644);
    }
  }
  for (const name of readdirSync(dist)) {
    if (partName.test(name) && !scripts.has(join(dist, name))) {
      rmSync(join(dist, name), { force: true });
    }
  }
  writeFileSync(memoryMode, JSON.stringify(flags));
  writeFileSync(stamp, process.version);
  try {
    if (["linux", "darwin"].includes(process.platform)) {
      execFileSync(process.execPath, ["--experimental-vm-modules", compileHome, packages], { stdio: "inherit", timeout: 35000 });
    }
  } catch (error) {
    rmSync(stamp, { force: true });
    throw error;
  }
}
