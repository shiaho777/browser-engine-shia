/* tslint:disable */
/* eslint-disable */

export class SvgFontDatabase {
    free(): void;
    [Symbol.dispose](): void;
    add(font: SvgFontFace): void;
    constructor();
}

export class SvgFontFace {
    private constructor();
    free(): void;
    [Symbol.dispose](): void;
}

export class SvgRaster {
    private constructor();
    free(): void;
    [Symbol.dispose](): void;
    into_pixels(): Uint8Array;
    readonly height: number;
    readonly intrinsic_aspect_ratio: number;
    readonly intrinsic_height: number;
    readonly intrinsic_width: number;
    readonly relative_height: boolean;
    readonly relative_width: boolean;
    readonly width: number;
}

export function decode_svg(bytes: Uint8Array | number[], scale: number): SvgRaster | undefined;

export function decode_svg_at(bytes: Uint8Array | number[], scale: number, width: number, height: number): SvgRaster | undefined;

export function decode_svg_at_with_fonts(bytes: Uint8Array | number[], scale: number, width: number, height: number, fonts: SvgFontDatabase): SvgRaster | undefined;

export function decode_svg_with_fonts(bytes: Uint8Array | number[], scale: number, fonts: SvgFontDatabase): SvgRaster | undefined;

export function load_svg_font(bytes: Uint8Array | number[], index: number, family: string): SvgFontFace | undefined;

export function measure_svg(bytes: Uint8Array | number[], id: string, width: number, height: number): Float32Array | undefined;

export function measure_svg_with_fonts(bytes: Uint8Array | number[], id: string, width: number, height: number, fonts: SvgFontDatabase): Float32Array | undefined;

export function svg_path_metrics(data: string, distance: number): Float64Array | undefined;
