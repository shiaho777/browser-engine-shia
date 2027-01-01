import { nodeId, textControlValueOf, type NodeId } from "@browser-engine/ir";
import type { TabSession } from "./tab-session.js";
import type { PageState } from "./page.js";
import type { AppRequest, Frame, NavState } from "@browser-engine/ipc";
import type { EngineViewport } from "./host-api.js";
import type { SessionHistorySnapshot, SessionStorageSnapshot } from "./session.js";

export interface RendererCheckpoint {
  readonly passive?: boolean;
  readonly drafts?: readonly TextDraft[];
  readonly history?: SessionHistorySnapshot;
  readonly nestedHistory?: boolean;
  readonly storage?: SessionStorageSnapshot;
  readonly uploads?: readonly (readonly [number, string])[];
  readonly viewport: EngineViewport;
  readonly scrollY: number;
}

export interface RendererCheckpointMessage {
  readonly kind: "renderer-checkpoint";
  readonly checkpoint: RendererCheckpoint;
}

export interface RendererRestoredMessage {
  readonly kind: "renderer-restored";
  readonly frame: Frame | null;
  readonly nav: NavState;
}

export interface RendererRecovery {
  readonly checkpoint: RendererCheckpoint;
  readonly skipReload: boolean;
  readonly original?: import("@browser-engine/guest").NetworkResponse;
  readonly migration?: true;
}

interface TextDraft {
  readonly url: string;
  readonly id: NodeId;
  readonly signature: string;
  readonly text: string;
  readonly start: number;
  readonly end: number;
}

function draftSignature(page: PageState, id: NodeId): string | null {
  const node = page.dom.nodes.get(id);
  if (!node || !page.runtime?.replaceText || page.srcdoc || !/^(https?:|engine:)\/\//.test(page.url)) return null;
  const attrs = node.attrs;
  const type = attrs?.get("type")?.toLowerCase() ?? "text";
  if (node.tag !== "textarea" && (node.tag !== "input" || !["text", "search"].includes(type))) return null;
  if (attrs?.has("disabled") || attrs?.has("readonly") || attrs?.has("hidden") || attrs?.has("form")) return null;
  const identity = [node.tag, type, attrs?.get("id"), attrs?.get("name"), attrs?.get("placeholder")];
  if (/(?:passw|passwd|pwd|token|secret|otp|pin\b|cvv|cvc|card|verification|验证码|密码|密钥)/i.test(identity.join(" "))) return null;
  for (let current = node; ; ) {
    const completion = current.attrs?.get("autocomplete")?.trim().toLowerCase();
    if (completion && completion !== "on") return null;
    if (current.tag === "form") {
      identity.push(current.attrs?.get("id"), current.attrs?.get("action"), current.attrs?.get("method"));
      break;
    }
    if (current.parent === null) break;
    const parent = page.dom.nodes.get(current.parent);
    if (!parent) return null;
    current = parent;
  }
  return JSON.stringify(identity);
}

export class DraftRecovery {
  #document: number | undefined;
  readonly #fields = new Map<NodeId, TextDraft>();
  #changed = false;

  target(tab: TabSession, msg: AppRequest): NodeId | null {
    switch (msg.kind) {
      case "commitText": return msg.preview ? null : nodeId(Number(msg.nodeId));
      case "editComposition": return msg.phase === "commit" ? nodeId(Number(msg.nodeId)) : null;
      case "insertText":
      case "pressKey":
      case "finishCut":
      case "clipboard": return tab.page?.runtime?.ui?.focusedId() ?? null;
      default: return null;
    }
  }

  update(tab: TabSession, target: NodeId | null): void {
    const key = tab.context.historyList.current?.documentKey;
    if (this.#document !== key) {
      this.#changed ||= this.#fields.size > 0;
      this.#fields.clear();
      this.#document = key;
    }
    const page = tab.page;
    if (!page) return;
    const composing = page.runtime?.ui?.compositionTargetId();
    for (const [id, field] of this.#fields) {
      if (id === composing) continue;
      const node = page.dom.nodes.get(id);
      if (field.url !== page.url || !node || (id !== target && textControlValueOf(page.dom, node) !== field.text)) {
        this.#fields.delete(id);
        this.#changed = true;
      }
    }
    if (target === null || target === composing) return;
    const node = page.dom.nodes.get(target);
    const signature = draftSignature(page, target);
    const text = node && signature ? textControlValueOf(page.dom, node) : "";
    if (!signature || !text || text.length > 65536) {
      if (this.#fields.delete(target)) this.#changed = true;
      return;
    }
    const state = page.dom.control?.get(target);
    const end = Math.min(text.length, state?.selectionEnd ?? text.length);
    const start = Math.min(end, state?.selectionStart ?? end);
    const previous = this.#fields.get(target);
    if (previous?.text === text && previous.signature === signature && previous.start === start && previous.end === end) return;
    if (!previous && this.#fields.size >= 16) return;
    this.#fields.set(target, { id: target, url: page.url, signature, text, start, end });
    this.#changed = true;
  }

  takeChanges(): readonly TextDraft[] | undefined {
    if (!this.#changed) return undefined;
    this.#changed = false;
    return [...this.#fields.values()];
  }

  async restore(tab: TabSession, drafts: readonly TextDraft[]): Promise<void> {
    const page = tab.page;
    if (!page?.runtime?.replaceText) return;
    this.#document = tab.context.historyList.current?.documentKey;
    for (const field of drafts) {
      if (field.url !== page.url || field.signature !== draftSignature(page, field.id)) continue;
      const node = page.dom.nodes.get(field.id);
      if (!node || textControlValueOf(page.dom, node) !== "") continue;
      const restored = page.runtime.replaceText(field.id, field.text, { start: field.start, end: field.end }, true);
      if (restored === field.text) this.#fields.set(field.id, field);
    }
    this.#changed = true;
    if (this.#fields.size) await tab.repaintRestoredDrafts();
  }
}
