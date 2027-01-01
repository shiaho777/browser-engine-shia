import { randomUUID } from "node:crypto";
import type { HistorySnapshot, AppRequest, AppReply, Frame, NavState } from "@browser-engine/ipc";
import type { LoadNavigationOptions } from "./session.js";
import { siteIsolationKey } from "./site-isolation.js";

export type LoadRequest = Extract<AppRequest, { kind: "load" }>;
export type Migration = Extract<AppRequest, { kind: "load" | "back" | "forward" }>;

export interface NavigationTransfer {
  readonly kind: "navigate-origin";
  readonly id: number;
  readonly request: LoadRequest;
  readonly referrer?: string;
  readonly remaining?: number;
  readonly historyIndex?: number;
}

export function loadRequest(url: string, viewport: LoadRequest["viewport"], options: LoadNavigationOptions): LoadRequest {
  return {
    kind: "load",
    url,
    viewport,
    keepAlive: options.keepAlive === true,
    push: options.push ?? true,
    referrerPolicy: options.referrerPolicy ?? null,
    initiator: options.initiator ?? null,
    initiatorAddressSpace: options.initiatorAddressSpace ?? null,
    navigationFromDocument: options.navigationFromDocument === true,
    method: options.method ?? null,
    body: options.body ?? null,
    contentType: options.contentType ?? null,
    opaqueInitiator: options.opaqueInitiator === true,
    suppressAttachment: options.suppressAttachment === true,
    formActionPolicy: options.formActionPolicy ?? null,
  };
}

export function validateTransfer(transfer: NavigationTransfer): void {
  const { id, request, remaining, referrer } = transfer;
  if (!Number.isSafeInteger(id) || id <= 0 || request?.kind !== "load" || typeof request.url !== "string" ||
      (transfer.historyIndex !== undefined && (!Number.isSafeInteger(transfer.historyIndex) || transfer.historyIndex < 0)) ||
      !siteIsolationKey(request.url) || (remaining !== undefined && (!Number.isInteger(remaining) || remaining < 0 || remaining > 20)) ||
      (referrer !== undefined && typeof referrer !== "string") ||
      (request.method !== null && !["GET", "HEAD", "POST"].includes(request.method.toUpperCase())) ||
      (request.body !== null && typeof request.body !== "string")) throw new Error("Invalid navigation transfer");
}

export function withNavigation(reply: AppReply, result: { frame: Frame | null; nav: NavState }): AppReply {
  if (!("nav" in reply)) throw new Error("Unexpected navigation transfer");
  const nav = { ...result.nav, pendingNewTabs: [...reply.nav.pendingNewTabs, ...result.nav.pendingNewTabs],
    pendingDownloads: [...reply.nav.pendingDownloads, ...result.nav.pendingDownloads] };
  if (reply.kind === "navStateReply") return { ...reply, nav };
  const frame = result.frame;
  if (reply.kind === "clickReply") return { ...reply, frame, nav, navigated: true, editable: null, editor: null };
  if (reply.kind === "pumpReply") return { ...reply, surfaceRows: null, frame, nav, frameRev: frame?.frameRev ?? reply.frameRev };
  if (reply.kind === "keyReply") return { ...reply, frame, nav, editor: null };
  return { ...reply, frame, nav };
}

export class RendererHistory {
  readonly #foreign = new Map<string, { index: number; entry: HistorySnapshot["entries"][number] }>();

  project(snapshot: HistorySnapshot, destination: string): HistorySnapshot {
    this.#foreign.clear();
    const origin = siteIsolationKey(destination);
    return { index: snapshot.index, entries: snapshot.entries.map((entry, index) => {
      const source = siteIsolationKey(entry.url);
      if (!source || source === origin) return entry;
      const url = source + "/#" + randomUUID();
      this.#foreign.set(url, { index, entry });
      return { url, title: "", scrollY: 0, stateJson: null, docKey: entry.docKey };
    }) };
  }

  restore(snapshot: HistorySnapshot): HistorySnapshot {
    if (!this.#foreign.size) return snapshot;
    return { index: snapshot.index, entries: snapshot.entries.map((entry, index) => {
      const record = this.#foreign.get(entry.url);
      return record?.index === index ? { ...record.entry, docKey: entry.docKey } : entry;
    }) };
  }
}
