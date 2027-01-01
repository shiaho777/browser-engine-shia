import { isMainThread, workerData } from "node:worker_threads";
import type { rendererFontCatalog, rendererFontPayload, SystemFontEntry } from "./font-index.js";

if (isMainThread && process.env["SHIA_RENDERER_CHILD"] === "1" && process.env["SHIA_GROUP_ENGINE"] === "1") {
  void import("harfbuzzjs").catch(() => undefined);
}

type FontCatalog = ReturnType<typeof rendererFontCatalog>;
type FontMessage = FontCatalog | ReturnType<typeof rendererFontPayload>;
type FontSource = Partial<FontMessage> & { sandboxed?: boolean };

function catalogFor(source: FontSource | null): Partial<FontCatalog> | null {
  if (source?.sandboxed && typeof source.systemFonts === "string") {
    if (process.platform === "darwin" && source.systemFonts === "system-index") return {};
    source.systemFonts = new Map(JSON.parse(source.systemFonts) as SystemFontEntry[]);
  }
  return source as Partial<FontCatalog> | null;
}

export let suppliedFonts: Partial<FontCatalog> | null = catalogFor(workerData as FontSource | null);
export let rendererGroupOrigin: string | undefined;

export function installRendererCatalog(origin: string, systemFonts: unknown, systemUiFont: unknown): void {
  if (!isMainThread || process.env["SHIA_RENDERER_CHILD"] !== "1" || process.env["SHIA_GROUP_ENGINE"] !== "1" ||
      rendererGroupOrigin || !origin || typeof systemFonts !== "string" && !(systemFonts instanceof Map)) {
    throw new Error("Invalid renderer font catalog");
  }
  suppliedFonts = catalogFor({ systemFonts, systemUiFont, sandboxed: true } as FontSource);
  rendererGroupOrigin = origin;
}
