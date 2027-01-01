import {
  decodeCssDataUrl, documentReferrerPolicy, headerReferrerPolicy, referrerPolicyToken, EMPTY_STYLE_IMPORTS, isActiveStylesheetLink, loadStyleImports, parseStyleSource, styleText,
  isEnabledStylesheetLink, isPreferredStylesheetLink, resolveUrl, type CspContext, type DomMutation, type FetchFn,
  type FineSession, type LinkedStylesheet, type ResourceSource, type SheetLoader, type StyleImportGraph,
} from "@browser-engine/cli/runtime";
import { DEFAULT_MEDIA_ENVIRONMENT, mediaQueryListMatches } from "@browser-engine/css-parser";
import { crossoriginSettings, integrityMatches, type NetworkRequest, type NetworkResponse, type NetworkStack } from "@browser-engine/guest";
import type { DomNode, NodeId } from "@browser-engine/ir";

const REQUEST_ATTRIBUTES = new Set(["href", "rel", "disabled", "crossorigin", "type", "integrity", "referrerpolicy"]);

interface LinkRequest {
  readonly url: string;
  readonly key: string;
  readonly integrity: string;
  readonly cors: ReturnType<typeof crossoriginSettings>;
  readonly referrerPolicy: string | undefined;
}

interface LinkState {
  readonly request: LinkRequest;
  cancel?: (() => void) | undefined;
}

interface ImportState {
  readonly source: object;
  cancel?: (() => void) | undefined;
}

const CSS_ENCODER = new TextEncoder();
const CSS_DECODER = new TextDecoder();
const CSS_IMPORT = /@import\b/i;
const EMPTY_CSS = new Uint8Array();

export function allowedStylesheetUrl(csp: CspContext | null | undefined, url: string, redirected = false): string | undefined {
  if (csp == null) return url;
  const gated = csp.gateSubresourceUrl(url);
  return !gated.blocked && csp.check("style", gated.url, "elem", { redirected }).allowed ? gated.url : undefined;
}

export function stylesheetResponseSource(
  response: NetworkResponse,
  documentUrl: string,
  context: { readonly opaque: boolean; readonly quirks: boolean; readonly cors: boolean; readonly imported?: boolean },
): ResourceSource | undefined {
  if (!response.ok) return undefined;
  const sameOrigin = !context.opaque && response.crossOrigin !== true &&
    new URL(response.url).origin === new URL(documentUrl).origin;
  const mime = response.headers["content-type"]?.split(";")[0]?.trim().toLowerCase();
  if (mime !== "text/css" && !(mime === undefined && context.imported) && !(sameOrigin && context.quirks)) return undefined;
  const referrerPolicy = headerReferrerPolicy(response.headers["referrer-policy"]);
  return { url: response.url, originClean: sameOrigin || context.cors, ...(referrerPolicy ? { referrerPolicy } : {}) };
}

export function observeLinkedStylesheets(session: FineSession, options: {
  readonly documentUrl: string;
  readonly responseReferrerPolicy?: string;
  readonly initialLoader?: SheetLoader;
  readonly awaitAllInitial?: boolean;
  readonly fetchFn?: FetchFn;
  readonly network?: NetworkStack;
  readonly requestContext: Pick<NetworkRequest, "resourceTiming" | "opaqueInitiator" | "initiatorAddressSpace" | "signal">;
  readonly dispatch: (id: NodeId, event: "load" | "error") => void;
  readonly schedule: (job: Promise<() => void>) => () => void;
}): { readonly dispose: () => void; readonly ready: Promise<void> } {
  const states = new Map<NodeId, LinkState>();
  const importsInFlight = new Map<NodeId, ImportState>();
  const importRequests = new Map<string, Promise<LinkedStylesheet | null>>();
  const ready: Promise<unknown>[] = [];
  let disposed = false;

  const describe = (node: DomNode): LinkRequest | undefined => {
    if (!isPreferredStylesheetLink(node)) return undefined;
    const attrs = node.attrs;
    const href = attrs?.get("href")?.trim();
    const type = attrs?.get("type")?.trim().toLowerCase();
    if (!href || (type && type !== "text/css")) return undefined;
    const url = resolveUrl(href, session.baseUrl);
    if (url === null) return undefined;
    const integrity = attrs?.get("integrity")?.trim() ?? "";
    const cors = crossoriginSettings(attrs?.get("crossorigin"));
    const referrerPolicy = referrerPolicyToken(attrs?.get("referrerpolicy")) ?? documentReferrerPolicy(session.dom, options.responseReferrerPolicy);
    const key = JSON.stringify([url, integrity, cors, referrerPolicy]);
    return { url, key, integrity, cors, referrerPolicy };
  };

  const allowedUrl = (url: string, redirected = false) => allowedStylesheetUrl(session.csp, url, redirected);
  const opaque = options.requestContext.opaqueInitiator === true;
  const documentOrigin = new URL(options.documentUrl).origin;

  const failedImport = (url: string, href: string, originClean = !opaque && new URL(url).origin === documentOrigin): LinkedStylesheet =>
    ({ url, href, bytes: EMPTY_CSS, originClean, failed: true });

  const load = async (request: LinkRequest, referrer?: string): Promise<LinkedStylesheet | null> => {
    const fail = (url = request.url): LinkedStylesheet | null => referrer === undefined ? null : failedImport(url, request.url);
    const url = allowedUrl(request.url);
    if (url === undefined) return fail();
    if (new URL(url).protocol === "data:") {
      const bytes = decodeCssDataUrl(url);
      return bytes !== undefined && integrityMatches(bytes, request.integrity)
        ? { bytes, url, href: request.url, originClean: true } : fail(url);
    }
    if (options.fetchFn !== undefined) {
      const bytes = await options.fetchFn(url);
      return bytes !== undefined && integrityMatches(bytes, request.integrity)
        ? { bytes, url, href: request.url, originClean: !opaque && new URL(url).origin === documentOrigin } : fail(url);
    }
    const response = await options.network?.request({
      url,
      ...options.requestContext,
      initiator: options.documentUrl,
      ...(referrer === undefined ? {} : { referrer }),
      initiatorType: referrer === undefined ? "link" : "css",
      initiatorCoep: session.isolation.coep,
      destination: "style",
      ...(request.cors ?? { mode: "no-cors", credentials: "include" }),
      ...(request.referrerPolicy === undefined ? {} : { referrerPolicy: request.referrerPolicy }),
      allowRedirect: (target) => allowedUrl(target, true) !== undefined,
    });
    if (response === undefined) return fail(url);
    const source = stylesheetResponseSource(response, options.documentUrl, {
      opaque, quirks: session.dom.nodes.get(session.dom.root)?.documentMode === "quirks",
      cors: request.cors !== null, imported: referrer !== undefined,
    });
    if (source === undefined ||
        request.integrity && (source.originClean !== true || !integrityMatches(response.body, request.integrity))) return fail(response.url);
    return { ...source, href: request.url, bytes: response.body };
  };

  const importGraph = (
    id: NodeId,
    source: LinkedStylesheet,
    referrer: string,
    documentPolicy: string | undefined,
    current: () => boolean,
    previous: StyleImportGraph = EMPTY_STYLE_IMPORTS,
  ): Promise<StyleImportGraph> | undefined => {
    if (!CSS_IMPORT.test(CSS_DECODER.decode(source.bytes))) return undefined;
    const sheet = parseStyleSource(source);
    if (sheet.imports === undefined) return undefined;
    return loadStyleImports(sheet, async (url, parent) => {
      const owner = parent ?? source;
      const from = parent?.url ?? referrer;
      const referrerPolicy = owner.referrerPolicy ?? documentPolicy;
      const key = JSON.stringify([url, from, referrerPolicy]);
      let request = importRequests.get(key);
      if (request === undefined) {
        request = load({ url, key, integrity: "", cors: null, referrerPolicy }, from)
          .catch(() => failedImport(url, url)).finally(() => importRequests.delete(key));
        importRequests.set(key, request);
      }
      const imported = await request;
      return owner.originClean === false && imported !== null && imported.originClean !== false
        ? { ...imported, originClean: false } : imported;
    }, () => current() && session.isDocumentAttached(id), previous);
  };

  const applyImports = (id: NodeId, source: LinkedStylesheet, owner: object, announce: boolean, initial: boolean): void => {
    const previous = importsInFlight.get(id);
    if (announce && previous?.source === owner) return;
    previous?.cancel?.();
    const state: ImportState = { source: owner };
    importsInFlight.set(id, state);
    const node = session.dom.nodes.get(id);
    const current = (): boolean => !disposed && importsInFlight.get(id) === state && session.isDocumentAttached(id) &&
      (node?.tag === "link" ? session.linkedStylesheet(id) === owner : session.dom.nodes.get(id)?.styleSheet === owner);
    const policy = documentReferrerPolicy(session.dom, options.responseReferrerPolicy);
    const work = importGraph(id, source, node?.tag === "link" ? source.url : options.documentUrl,
      policy, current, announce ? EMPTY_STYLE_IMPORTS : session.styleImports(id));
    if (work === undefined) {
      session.setStyleImports(id, EMPTY_STYLE_IMPORTS);
      if (announce) state.cancel = options.schedule(Promise.resolve(() => {
        if (!current()) return;
        state.cancel = undefined;
        options.dispatch(id, "load");
      }));
      return;
    }
    const commit = (graph: StyleImportGraph): void => {
      if (current()) session.setStyleImports(id, graph);
    };
    const query = node?.attrs?.get("media")?.trim();
    const blocks = initial && (query === undefined || query === "" ||
      mediaQueryListMatches(query, session.mediaEnvironment ?? DEFAULT_MEDIA_ENVIRONMENT));
    if (blocks) ready.push(work.then(commit));
    state.cancel = options.schedule(work.then(graph => () => {
      if (!current()) return;
      state.cancel = undefined;
      commit(graph);
      if (announce) options.dispatch(id, graphFailed(graph) ? "error" : "load");
    }));
  };

  const reconcileEmbedded = (id: NodeId, announce: boolean, initial = false): void => {
    const node = session.dom.nodes.get(id);
    const sheet = node?.styleSheet;
    const type = node?.attrs?.get("type")?.trim().toLowerCase();
    if (node === undefined || sheet === undefined || type && type !== "text/css" ||
        !session.isDocumentAttached(id) || session.csp?.checkInline("style", {
          text: styleText(session.dom, node), nonce: node.attrs?.get("nonce"),
        }, "elem").allowed === false) {
      importsInFlight.get(id)?.cancel?.();
      importsInFlight.delete(id);
      session.setStyleImports(id, EMPTY_STYLE_IMPORTS);
      return;
    }
    applyImports(id, { url: sheet.baseUrl, bytes: CSS_ENCODER.encode(sheet.text), originClean: !opaque }, sheet, announce, initial);
  };

  const scheduleCompletion = (id: NodeId, state: LinkState, work: Promise<LinkedStylesheet | null>, apply = true, initial = false): void => {
    const current = (): boolean => !disposed && states.get(id) === state && session.isDocumentAttached(id);
    const complete = (sheet: LinkedStylesheet | null, graph: StyleImportGraph) => (): void => {
      if (disposed || states.get(id) !== state || !session.isDocumentAttached(id)) return;
      state.cancel = undefined;
      if (apply || !initial) session.setStyleImports(id, graph);
      if (apply) session.setLinkedStylesheet(id, sheet);
      options.dispatch(id, sheet === null || graphFailed(graph) ? "error" : "load");
    };
    const pending = work.then(async (sheet) => {
      const graph = sheet === null || !current() ? EMPTY_STYLE_IMPORTS
        : await importGraph(id, sheet, sheet.url, documentReferrerPolicy(session.dom, options.responseReferrerPolicy), current) ?? EMPTY_STYLE_IMPORTS;
      if (initial && current()) {
        session.setStyleImports(id, graph);
        if (apply) session.setLinkedStylesheet(id, sheet);
      }
      return complete(sheet, graph);
    }, () => complete(null, EMPTY_STYLE_IMPORTS));
    if (initial) ready.push(pending);
    state.cancel = options.schedule(pending);
  };

  const reconcile = (id: NodeId): void => {
    const node = session.dom.nodes.get(id);
    const previous = states.get(id);
    const connected = node !== undefined && session.isDocumentAttached(id);
    const request = connected ? describe(node) : undefined;
    if (request === undefined) {
      previous?.cancel?.();
      states.delete(id);
      importsInFlight.get(id)?.cancel?.();
      importsInFlight.delete(id);
      session.setStyleImports(id, EMPTY_STYLE_IMPORTS);
      session.setLinkedStylesheet(id, connected && isPreferredStylesheetLink(node) ? null : undefined);
      return;
    }
    if (node?.attrs?.has("disabled")) {
      if (previous?.cancel !== undefined) {
        previous.cancel();
        states.delete(id);
      }
      return;
    }
    if (previous?.request.key === request.key) return;
    previous?.cancel?.();
    const state: LinkState = { request };
    states.set(id, state);
    importsInFlight.get(id)?.cancel?.();
    importsInFlight.delete(id);
    session.setLinkedStylesheet(id, session.linkedStylesheet(id) ?? null);
    scheduleCompletion(id, state, load(request));
  };

  const visitStyles = (root: NodeId, visit: (node: DomNode) => void): void => {
    const queue = [root];
    for (const id of queue) {
      const node = session.dom.nodes.get(id);
      if (node === undefined || node.tag === "template") continue;
      if (node.tag === "link" || node.tag === "style") visit(node);
      for (const child of node.children) queue.push(child);
      if (node.shadow !== undefined) queue.push(node.shadow);
    }
  };

  const initialRequests = new Map<string, Promise<LinkedStylesheet | null>>();
  visitStyles(session.dom.root, (node) => {
    if (node.tag === "style") {
      reconcileEmbedded(node.id, true, true);
      return;
    }
    if (!isEnabledStylesheetLink(node)) return;
    const blocking = options.awaitAllInitial === true || isActiveStylesheetLink(node, session.mediaEnvironment);
    const request = describe(node);
    if (request === undefined) return;
    const state: LinkState = { request };
    states.set(node.id, state);
    const url = allowedUrl(request.url);
    const data = url?.startsWith("data:") === true;
    if (url !== undefined && !data && (options.initialLoader === undefined || options.initialLoader.requiresElementRequest?.(url) === true)) {
      const key = JSON.stringify([url, request.cors, request.integrity]);
      let work = initialRequests.get(key);
      if (work === undefined) {
        work = load(request);
        initialRequests.set(key, work);
      }
      scheduleCompletion(node.id, state, work, true, blocking);
      return;
    }
    const bytes = url === undefined ? undefined : data
      ? decodeCssDataUrl(url) : options.initialLoader?.(url);
    const source = url === undefined ? undefined : options.initialLoader?.source?.(url) ?? {
      url, originClean: data || !opaque && new URL(url).origin === documentOrigin,
    };
    const initialSheet = bytes !== undefined && source !== undefined &&
      (!request.integrity || source.originClean === true && integrityMatches(bytes, request.integrity))
      ? { ...source, bytes, href: request.url } : null;
    session.setLinkedStylesheet(node.id, initialSheet);
    scheduleCompletion(node.id, state, Promise.resolve(initialSheet), false, blocking);
  });

  const unsubscribe = session.onMutation((mutation: DomMutation) => {
    const target = session.dom.nodes.get(mutation.target);
    if (target?.tag === "style" &&
        (mutation.kind === "childList" ||
          mutation.kind === "attributes" && ["type", "media", "nonce"].includes(mutation.attributeName ?? ""))) {
      reconcileEmbedded(target.id, true);
    } else if (mutation.kind === "characterData" && target?.parent != null &&
        session.dom.nodes.get(target.parent)?.tag === "style") reconcileEmbedded(target.parent, true);
    if (mutation.kind === "attributes") {
      if (mutation.attributeName !== null && REQUEST_ATTRIBUTES.has(mutation.attributeName) &&
          session.dom.nodes.get(mutation.target)?.tag === "link") reconcile(mutation.target);
      return;
    }
    if (mutation.kind !== "childList") return;
    for (const id of mutation.removedNodes) {
      visitStyles(id, (element) => {
        if (session.isDocumentAttached(element.id)) return;
        states.get(element.id)?.cancel?.();
        states.delete(element.id);
        importsInFlight.get(element.id)?.cancel?.();
        importsInFlight.delete(element.id);
        session.setStyleImports(element.id, EMPTY_STYLE_IMPORTS);
        session.setLinkedStylesheet(element.id, undefined);
      });
    }
    for (const id of mutation.addedNodes) visitStyles(id, (element) => {
      if (element.tag === "style") reconcileEmbedded(element.id, true);
      else reconcile(element.id);
    });
  }, { ignoreClass: true });

  const stopEdits = session.onStylesheetEdit((id) => {
    if (session.dom.nodes.get(id)?.tag === "style") reconcileEmbedded(id, false);
    else {
      const current = session.linkedStylesheet(id);
      if (current != null) applyImports(id, current, current, false, false);
    }
  });

  const dispose = (): void => {
    disposed = true;
    unsubscribe();
    stopEdits();
    for (const state of states.values()) state.cancel?.();
    for (const state of importsInFlight.values()) state.cancel?.();
    states.clear();
    importsInFlight.clear();
    importRequests.clear();
  };
  return { ready: Promise.all(ready).then(() => {}), dispose };
}

function graphFailed(graph: StyleImportGraph): boolean {
  return graph.some(entry => entry !== null && (entry.source.failed === true || graphFailed(entry.imports)));
}
