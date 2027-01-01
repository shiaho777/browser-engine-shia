/**
 * Stage 5 IR: DisplayList (design.md §6, §10).
 *
 * Output of the paint engine: a backend-agnostic sequence of abstract paint
 * commands. Nominally branded `"DisplayList"`. The Paint_Backend consumes ONLY
 * this value (Requirement 3.5) — it receives no handle to any upstream IR, so
 * reverse reads are structurally impossible.
 *
 * The backend value types below (`BorderSide`, `Glyph`, `DecodedImage`,
 * `Matrix`) are minimal Phase 0 shapes sufficient to type the boundary; the
 * paint engine / backends refine them in later phases without changing the
 * nominal brand.
 */
import type { Branded } from "./brand.js";
import type { Point, Rect } from "./geometry.js";
import type { Color, Edges, Px } from "./values.js";

/** Styling of a single box border edge. */
export interface BorderSide {
  readonly width: Px;
  readonly style: "none" | "solid" | "dashed" | "dotted" | "double";
  readonly color: Color;
}

export interface FontAxisValue {
  readonly tag: string;
  readonly value: number;
}

/**
 * A positioned, shaped glyph (produced by the text shaper, e.g. HarfBuzz —
 * RFC 0002). `glyphId` is a REAL font-local glyph index; `faceIndex` names the
 * face inside the pipeline font table the backend was constructed with. No
 * code-point semantics survive past the shaping stage.
 */
export interface Glyph {
  readonly glyphId: number;
  readonly faceIndex: number;
  readonly advance: Px;
  readonly offset: Point;
  readonly rotation?: 90 | -90;
  readonly variations?: readonly FontAxisValue[];
}

/** One frame of an animated image. `pixels` is the full composited bitmap. */
export interface ImageFrame {
  /**
   * How long this frame stays up, in milliseconds. `0` is sampled as 100,
   * which is how browsers treat a GIF delay of zero.
   */
  readonly delayMs: number;
  /** RGBA8888 straight-alpha, same size as the image. */
  readonly pixels: Uint8ClampedArray;
}

export interface ImageIntrinsicSize {
  readonly width: number;
  readonly height: number;
  readonly aspectRatio?: number;
  readonly relativeWidth?: true;
  readonly relativeHeight?: true;
}

export interface ImageAnimation {
  readonly delaysMs: Float64Array;
  readonly retainedBytes: number;
  pixelsAt(index: number): Uint8ClampedArray | undefined;
}

/** A decoded raster image (produced by a reused decode library). */
export interface DecodedImage {
  readonly solidColor?: Color;
  readonly opaqueRects?: readonly {
    readonly left: number;
    readonly top: number;
    readonly right: number;
    readonly bottom: number;
    readonly color: Color;
  }[];
  readonly width: number;
  readonly height: number;
  readonly intrinsicSize?: ImageIntrinsicSize;
  readonly sourceSize?: { readonly width: number; readonly height: number };
  /**
   * RGBA8888 straight-alpha, length === width * height * 4.
   * For an animated image this is frame 0, the same buffer as `frames[0]`.
   */
  readonly pixels: Uint8ClampedArray;
  /** Sniffed container format ("png" | "jpeg" | "webp" | …) for diagnostics. */
  readonly format?: string;
  /**
   * Every frame, including frame 0. Absent, or shorter than 2, means a still
   * image — callers keep using `pixels`.
   */
  readonly frames?: readonly ImageFrame[];
  readonly animation?: ImageAnimation;
  /**
   * How many times to play `frames`. `0` or absent means forever. After a
   * finite run, sampling holds the last frame.
   */
  readonly loopCount?: number;
}

type ImageViewportRasterizer = (width: number, height: number) => DecodedImage | undefined;
const imageViewportRasterizers = new WeakMap<DecodedImage, ImageViewportRasterizer>();

export function registerImageViewportRasterizer(image: DecodedImage, rasterize: ImageViewportRasterizer): void {
  imageViewportRasterizers.set(image, rasterize);
}

export function copyImageViewportRasterizer(source: DecodedImage, target: DecodedImage): void {
  const rasterize = imageViewportRasterizers.get(source);
  if (rasterize !== undefined) registerImageViewportRasterizer(target, rasterize);
}

export function rasterImageViewport(image: DecodedImage, width: number, height: number): DecodedImage {
  if (!(width > 0 && height > 0)) return image;
  return imageViewportRasterizers.get(image)?.(width, height) ?? image;
}

export type ImageSampling = "nearest" | "linear";

/** A 2D affine transform `[a, b, c, d, e, f]`. */
export type Matrix = readonly [
  a: number,
  b: number,
  c: number,
  d: number,
  e: number,
  f: number,
];

export interface TilePattern {
  readonly area: Rect;
  readonly step: { readonly x: Px; readonly y: Px };
  readonly repeatX: boolean;
  readonly repeatY: boolean;
  readonly radius?: Px;
}

export interface ImageTileCommand extends TilePattern {
  readonly op: "tile";
  readonly src: DecodedImage;
  readonly tile: { readonly width: Px; readonly height: Px };
  readonly origin: Point;
  readonly sampling?: ImageSampling;
}

export interface ImageMaskCommand extends ImageTileCommand {
  readonly unclipped?: true;
}

/** A backend-agnostic paint command. Skia/Canvas/SVG backends each interpret these. */
export type PaintCmd =
  | { readonly op: "rect"; readonly rect: Rect; readonly fill: Color; readonly radius?: Px }
  | { readonly op: "border"; readonly rect: Rect; readonly edges: Edges<BorderSide>; readonly radius?: Px }
  | {
      readonly op: "text";
      readonly glyphs: readonly Glyph[];
      readonly at: Point;
      readonly fill: Color;
      /**
       * The cell height (computed `font-size`, CSS px) the backend scales each
       * glyph bitmap to. A glyph's `advance` is the horizontal cell width and
       * `offset` its position relative to `at`, so the backend rasterizes each
       * glyph into `[at + offset, advance × fontSize]`.
       */
      readonly fontSize: Px;
      readonly fontPalette?: string;
      readonly ascentEm?: number;
      readonly fontWeight?: number;
      /** `italic` or `oblique` asks the backend for a synthetic shear. `normal` stays upright. */
      readonly fontStyle?: "normal" | "italic" | "oblique";
      /**
       * `font-synthesis` gate for fake bolding (RFC 0006): `false` when the
       * run's computed `font-synthesis` lacks `weight` — the backend must not
       * embolden. Absent ⇒ synthesis allowed (spec initial value).
       */
      readonly synthesizeBold?: boolean;
      /** `false` when `font-synthesis` lacks `style`. Absent ⇒ a shear is allowed. */
      readonly synthesizeStyle?: boolean;
    }
  | { readonly op: "line"; readonly from: Point; readonly to: Point; readonly fill: Color; readonly width: Px }
  | {
      readonly op: "linear-gradient";
      readonly rect: Rect;
      readonly pattern?: TilePattern;
      /** CSS angle in degrees. `0` is up, `90` is to the right, `180` is down. */
      readonly angle: number;
      readonly stops: readonly { readonly color: Color; readonly offset: number }[];
    }
  | {
      readonly op: "radial-gradient";
      readonly rect: Rect;
      readonly pattern?: TilePattern;
      /** First stop at the center, last stop at the ending shape. */
      readonly stops: readonly { readonly color: Color; readonly offset: number }[];
      /**
       * Center in the same space as `rect`. Absent ⇒ the box center, and the
       * ending shape is the ellipse through the farthest corner.
       */
      readonly cx?: number;
      readonly cy?: number;
      /** Ending radii in CSS pixels. Absent with `cx`/`cy` ⇒ that default ellipse. */
      readonly rx?: number;
      readonly ry?: number;
    }
  | {
      readonly op: "conic-gradient";
      readonly rect: Rect;
      readonly pattern?: TilePattern;
      /** First stop at `from`, then clockwise. `0` is up. */
      readonly from: number;
      /** Center in the same space as `rect`. */
      readonly cx: number;
      readonly cy: number;
      readonly stops: readonly { readonly color: Color; readonly offset: number }[];
    }
  | {
      readonly op: "image";
      readonly rect: Rect;
      readonly src: DecodedImage;
      readonly radius?: Px;
      readonly sampling?: ImageSampling;
      /** Source crop in image pixels. Absent ⇒ the whole bitmap. */
      readonly srcRect?: Rect;
    }
  | ImageTileCommand
  | {
      readonly op: "push-clip";
      readonly rect: Rect;
      readonly radius?: Px;
      /** Optional hole subtracted from the clip (CSS box-shadow outset ring:
       * the element's own border box is excluded so the shadow shows only
       * OUTSIDE the box). */
      readonly exclude?: Rect;
    }
  | { readonly op: "pop-clip" }
  | {
      readonly op: "push-layer";
      readonly opacity: number;
      readonly transform: Matrix;
      /** CSS `filter` functions to apply to the layer before compositing (e.g. `blur(4px) grayscale(1)`); absent / `"none"` ⇒ no filter. */
      readonly filter?: string;
      /** How the layer composites onto the backdrop. Absent / `"normal"` ⇒ source-over. */
      readonly blend?: string;
      readonly mask?: ImageMaskCommand;
    }
  | { readonly op: "pop-layer" };

export type GradientCommand = Extract<PaintCmd, { op: "linear-gradient" | "radial-gradient" | "conic-gradient" }>;
/** The abstract paint output. Nominally branded. */
export type DisplayList = Branded<
  {
    readonly commands: readonly PaintCmd[];
    readonly nextImageFrameMs?: number;
    readonly textInputArea?: Rect;
  },
  "DisplayList"
>;
