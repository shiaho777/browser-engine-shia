export interface EngineViewport {
  readonly width: number;
  readonly height: number;
  readonly devicePixelRatio?: number;
  /** User/system media preferences (prefers-* media features). */
  readonly prefersColorScheme?: "light" | "dark";
  readonly prefersReducedMotion?: boolean;
}

export interface EngineFrame {
  readonly url: string;
  readonly title: string;
  readonly width: number;
  readonly height: number;
  readonly pngBase64: string;
  readonly frameRev?: number;
  readonly bytes: number;
  readonly durationMs: number;
}

export interface EngineNavState {
  readonly canGoBack: boolean;
  readonly canGoForward: boolean;
  readonly url: string;
}

export interface EngineHitInfo {
  readonly x: number;
  readonly y: number;
  readonly nodeId: string | null;
  readonly tag: string | null;
  readonly href: string | null;
  readonly cursor: "default" | "pointer";
}

export interface WheelInput {
  readonly x: number;
  readonly y: number;
  readonly dx: number;
  readonly dy: number;
  readonly modifiers: number;
}

export type WheelRemainder = readonly [number, number] | null;

export interface EngineClickResult {
  readonly hit: EngineHitInfo;
  readonly navigated: boolean;
  readonly frame: EngineFrame;
}

export interface EngineHost {
  navigate(target: string, viewport?: EngineViewport): Promise<EngineFrame>;
  loadHtml(html: string, title?: string, viewport?: EngineViewport): Promise<EngineFrame>;
  back(viewport?: EngineViewport): Promise<EngineFrame | null>;
  forward(viewport?: EngineViewport): Promise<EngineFrame | null>;
  reload(viewport?: EngineViewport): Promise<EngineFrame | null>;
  setViewport(viewport: EngineViewport): Promise<EngineFrame | null>;
  hitTest(x: number, y: number): Promise<EngineHitInfo> | EngineHitInfo;
  click(x: number, y: number, viewport?: EngineViewport): Promise<EngineClickResult>;
  navState(): EngineNavState;
}

export const DEFAULT_APP_VIEWPORT: EngineViewport = Object.freeze({
  width: 1024,
  height: 720,
});

export function normalizeViewport(
  input: Partial<EngineViewport> | null | undefined,
  fallback: EngineViewport = DEFAULT_APP_VIEWPORT,
  minEdge = 200,
): EngineViewport {
  const width = Number(input?.width);
  const height = Number(input?.height);
  const dprIn = Number(input?.devicePixelRatio ?? fallback.devicePixelRatio ?? 1);
  const devicePixelRatio =
    Number.isFinite(dprIn) && dprIn >= 1 ? Math.min(Math.max(dprIn, 1), 3) : 1;
  return {
    width: Number.isFinite(width) && width >= minEdge ? Math.min(Math.floor(width), 4096) : fallback.width,
    height: Number.isFinite(height) && height >= minEdge ? Math.min(Math.floor(height), 4096) : fallback.height,
    devicePixelRatio,
    ...(input?.prefersColorScheme !== undefined || fallback.prefersColorScheme !== undefined
      ? { prefersColorScheme: input?.prefersColorScheme ?? fallback.prefersColorScheme ?? "light" }
      : {}),
    ...(input?.prefersReducedMotion === true || fallback.prefersReducedMotion === true
      ? { prefersReducedMotion: true }
      : {}),
  };
}

export function viewportChanged(a: EngineViewport, b: EngineViewport): boolean {
  return a.width !== b.width || a.height !== b.height ||
    (a.devicePixelRatio ?? 1) !== (b.devicePixelRatio ?? 1) ||
    (a.prefersColorScheme ?? "light") !== (b.prefersColorScheme ?? "light") ||
    (a.prefersReducedMotion ?? false) !== (b.prefersReducedMotion ?? false);
}
