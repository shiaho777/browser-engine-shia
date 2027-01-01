import { randomUUID } from "node:crypto";
import { disposeMessage, prepareWindowMessage, type WindowMessage } from "@browser-engine/cli/runtime";
import type { AuxiliaryReferenceUpdate, WindowMessageTransfer } from "./session.js";

interface WindowReference {
  readonly name: string | null;
  readonly proxy: object;
  readonly pending: { origin: string; message: WindowMessage }[];
  tabId: number | null;
  ready: boolean;
  closed: boolean;
}

export class AuxiliaryWindows {
  readonly #references = new Map<string, WindowReference>();
  readonly #named = new Map<string, string>();
  readonly #byTab = new Map<number, WindowReference>();

  constructor(readonly opener: number, readonly send: (transfer: WindowMessageTransfer) => void,
    readonly focus: (tabId: number) => void, readonly close: (id: string) => void) {}

  open(name: string | null, origin: () => string): { id: string; proxy: object } {
    const namedId = name === null ? undefined : this.#named.get(name);
    const existing = namedId === undefined ? undefined : this.#references.get(namedId);
    if (namedId !== undefined && existing !== undefined) return { id: namedId, proxy: existing.proxy };
    const id = randomUUID();
    const proxy = {
      get window() { return proxy; },
      get self() { return proxy; },
      get frames() { return proxy; },
      get closed() { return reference.closed; },
      close: (): void => { if (!reference.closed) this.close(id); },
      focus: (): void => {
        if (!reference.closed && reference.tabId !== null) this.focus(reference.tabId);
      },
      postMessage: (data: unknown, target?: unknown, transfer?: unknown): void => {
        if (reference.closed) return;
        const message = prepareWindowMessage(data, target, transfer);
        const sender = origin();
        if (!reference.ready || reference.tabId === null) reference.pending.push({ origin: sender, message });
        else this.send({ fromTabId: this.opener, targetTabId: reference.tabId, origin: sender, message });
      },
    };
    const reference: WindowReference = { name, proxy, tabId: null, ready: false, closed: false, pending: [] };
    this.#references.set(id, reference);
    if (name !== null) this.#named.set(name, id);
    return { id, proxy };
  }

  update(update: AuxiliaryReferenceUpdate): void {
    const reference = this.#references.get(update.referenceId);
    if (reference === undefined) return;
    if (update.state === "closed") {
      this.#close(update.referenceId, reference);
    } else if (update.state === "connected") {
      if (reference.tabId !== null && reference.tabId !== update.tabId && this.#byTab.get(reference.tabId) === reference) {
        this.#byTab.delete(reference.tabId);
      }
      reference.tabId = update.tabId;
      this.#byTab.set(update.tabId, reference);
    } else if (reference.tabId !== null) {
      reference.ready = true;
      for (const { origin, message } of reference.pending.splice(0)) {
        this.send({ fromTabId: this.opener, targetTabId: reference.tabId, origin, message });
      }
    }
  }

  source(tabId: number): object | undefined {
    return this.#byTab.get(tabId)?.proxy;
  }

  tabIds(): Iterable<number> {
    return this.#byTab.keys();
  }

  dispose(): void {
    for (const [id, reference] of this.#references) this.#close(id, reference);
  }

  #close(id: string, reference: WindowReference): void {
    reference.closed = true;
    for (const { message } of reference.pending.splice(0)) disposeMessage(message.packet);
    this.#references.delete(id);
    if (reference.name !== null && this.#named.get(reference.name) === id) this.#named.delete(reference.name);
    if (reference.tabId !== null && this.#byTab.get(reference.tabId) === reference) this.#byTab.delete(reference.tabId);
  }
}
