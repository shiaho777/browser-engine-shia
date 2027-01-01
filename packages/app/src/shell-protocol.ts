import type { AudioPlayback, PressKeyRequest, TextEditorState } from "@browser-engine/ipc";

export type KeyInputOptions = Partial<Omit<PressKeyRequest, "kind" | "key" | "code">>;

/**
 * Wire contract between the shell server (`server.ts`) and the browser UI
 * (`packages/app/client`). Type-only: the client imports it through a project
 * reference, so nothing here may carry runtime code.
 */

export interface ShellViewport {
  readonly width: number;
  readonly height: number;
  readonly devicePixelRatio: number;
  readonly prefersColorScheme: "light" | "dark";
  readonly prefersReducedMotion: boolean;
}

/** Metadata for the latest frame of one tab; the pixels live at `/api/tabs/:id/frame.png`. */
export interface FrameInfo {
  readonly compiledHome?: boolean;
  readonly homeReference?: string;
  readonly tabId: number;
  /** Server-side sequence; bumps only when the pixels actually changed. */
  readonly seq: number;
  readonly url: string;
  readonly title: string;
  /** Layout size in CSS px (the PNG may be larger on HiDPI). */
  readonly width: number;
  readonly height: number;
  readonly scrollY: number;
  readonly contentHeight: number;
  readonly bytes: number;
  readonly durationMs: number;
  readonly frameRev: number;
  readonly scriptsRun: number;
  readonly scriptsLoaded: number;
  readonly scriptsFailed: number;
  readonly moduleUrls: number;
  readonly modulesLinked: number;
  readonly esmSupported: boolean;
  readonly mutations: number;
  readonly scriptError: string | null;
  readonly audio: readonly AudioPlayback[];
}

export interface TabInfo {
  readonly id: number;
  readonly title: string;
  readonly url: string;
  readonly active: boolean;
  readonly loading: boolean;
  readonly crashed: boolean;
  readonly bookmarked: boolean;
  readonly bookmarkable: boolean;
  readonly canGoBack: boolean;
  readonly canGoForward: boolean;
  readonly crossOriginIsolated: boolean;
}

export type DownloadStateName = "started" | "progress" | "completed" | "failed";

export interface DownloadInfo {
  readonly id: number;
  readonly url: string;
  readonly filename: string;
  readonly path: string;
  readonly bytes: number;
  readonly totalBytes: number | null;
  readonly state: DownloadStateName;
  readonly error: string | null;
  readonly updatedAt: number;
}

export interface EditableInfo {
  readonly nodeId: string;
  readonly tag: string;
  readonly value: string;
  /** Viewport-relative CSS px. */
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly multiline: boolean;
  readonly password: boolean;
  readonly choices: readonly { id: string; label: string; disabled: boolean; selected: boolean }[] | null;
  /** The control's specified directionality; `auto` means first-strong per
   *  paragraph (the editor applies `unicode-bidi: plaintext`). */
  readonly dir: string;
}

export interface HitResult {
  readonly cursor: "default" | "pointer" | "text";
  readonly href: string | null;
  readonly tag: string | null;
  readonly editable: EditableInfo | null;
}

export interface ShellSnapshot {
  readonly tabs: readonly TabInfo[];
  readonly frames: readonly FrameInfo[];
  readonly downloads: readonly DownloadInfo[];
}

export type ShellEvent =
  | ({ readonly type: "snapshot" } & ShellSnapshot)
  | { readonly type: "tabs"; readonly tabs: readonly TabInfo[] }
  | { readonly type: "frame"; readonly frame: FrameInfo }
  | { readonly type: "media"; readonly tabId: number }
  | { readonly type: "download"; readonly download: DownloadInfo };

export interface OpResponse {
  readonly ok: true;
  readonly tabs: readonly TabInfo[];
  readonly frame: FrameInfo | null;
}

export interface ClickResponse extends OpResponse {
  readonly hit: HitResult;
  readonly navigated: boolean;
  readonly editor: TextEditorState | null;
}

export interface KeyResponse extends OpResponse {
  readonly editor: TextEditorState | null;
}

export interface ClipboardResponse extends KeyResponse {
  readonly clipboardText: string | null;
  readonly cutId: string | null;
}

export interface HoverResponse {
  readonly ok: true;
  readonly hit: HitResult;
}

export interface ErrorResponse {
  readonly ok: false;
  readonly error: string;
  /** The tab's renderer died; the next operation respawns it. */
  readonly crashed?: boolean;
}

export interface HealthResponse {
  readonly ok: true;
  readonly engine: "fine";
  readonly tabs: number;
  readonly fonts: string;
}
