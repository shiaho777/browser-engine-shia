export interface AvifModule {
  readonly HEAPU8: Uint8Array;
  readonly HEAPU32: Uint32Array;
  _malloc(length: number): number;
  _free(pointer: number): void;
  _shia_avif_open(pointer: number, length: number): number;
  _shia_avif_close(handle: number): void;
  _shia_avif_geometry(handle: number): number;
  _shia_avif_count(handle: number): number;
  _shia_avif_repetition(handle: number): number;
  _shia_avif_duration(handle: number, index: number): number;
  _shia_avif_frame(handle: number, index: number): number;
}

export default function createAvifModule(options: { readonly wasmBinary: Uint8Array }): Promise<AvifModule>;
