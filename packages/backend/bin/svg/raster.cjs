/* @ts-self-types="./raster.d.ts" */

class SvgFontDatabase {
    __destroy_into_raw() {
        const ptr = this.__wbg_ptr;
        this.__wbg_ptr = 0;
        SvgFontDatabaseFinalization.unregister(this);
        return ptr;
    }
    free() {
        const ptr = this.__destroy_into_raw();
        wasm.__wbg_svgfontdatabase_free(ptr, 0);
    }
    /**
     * @param {SvgFontFace} font
     */
    add(font) {
        _assertClass(font, SvgFontFace);
        wasm.svgfontdatabase_add(this.__wbg_ptr, font.__wbg_ptr);
    }
    constructor() {
        const ret = wasm.svgfontdatabase_new();
        this.__wbg_ptr = ret;
        SvgFontDatabaseFinalization.register(this, this.__wbg_ptr, this);
        return this;
    }
}
if (Symbol.dispose) SvgFontDatabase.prototype[Symbol.dispose] = SvgFontDatabase.prototype.free;
exports.SvgFontDatabase = SvgFontDatabase;

class SvgFontFace {
    static __wrap(ptr) {
        const obj = Object.create(SvgFontFace.prototype);
        obj.__wbg_ptr = ptr;
        SvgFontFaceFinalization.register(obj, obj.__wbg_ptr, obj);
        return obj;
    }
    __destroy_into_raw() {
        const ptr = this.__wbg_ptr;
        this.__wbg_ptr = 0;
        SvgFontFaceFinalization.unregister(this);
        return ptr;
    }
    free() {
        const ptr = this.__destroy_into_raw();
        wasm.__wbg_svgfontface_free(ptr, 0);
    }
}
if (Symbol.dispose) SvgFontFace.prototype[Symbol.dispose] = SvgFontFace.prototype.free;
exports.SvgFontFace = SvgFontFace;

class SvgRaster {
    static __wrap(ptr) {
        const obj = Object.create(SvgRaster.prototype);
        obj.__wbg_ptr = ptr;
        SvgRasterFinalization.register(obj, obj.__wbg_ptr, obj);
        return obj;
    }
    __destroy_into_raw() {
        const ptr = this.__wbg_ptr;
        this.__wbg_ptr = 0;
        SvgRasterFinalization.unregister(this);
        return ptr;
    }
    free() {
        const ptr = this.__destroy_into_raw();
        wasm.__wbg_svgraster_free(ptr, 0);
    }
    /**
     * @returns {number}
     */
    get height() {
        const ret = wasm.__wbg_get_svgraster_height(this.__wbg_ptr);
        return ret >>> 0;
    }
    /**
     * @returns {number}
     */
    get intrinsic_aspect_ratio() {
        const ret = wasm.__wbg_get_svgraster_intrinsic_aspect_ratio(this.__wbg_ptr);
        return ret;
    }
    /**
     * @returns {number}
     */
    get intrinsic_height() {
        const ret = wasm.__wbg_get_svgraster_intrinsic_height(this.__wbg_ptr);
        return ret >>> 0;
    }
    /**
     * @returns {number}
     */
    get intrinsic_width() {
        const ret = wasm.__wbg_get_svgraster_intrinsic_width(this.__wbg_ptr);
        return ret >>> 0;
    }
    /**
     * @returns {boolean}
     */
    get relative_height() {
        const ret = wasm.__wbg_get_svgraster_relative_height(this.__wbg_ptr);
        return ret !== 0;
    }
    /**
     * @returns {boolean}
     */
    get relative_width() {
        const ret = wasm.__wbg_get_svgraster_relative_width(this.__wbg_ptr);
        return ret !== 0;
    }
    /**
     * @returns {number}
     */
    get width() {
        const ret = wasm.__wbg_get_svgraster_width(this.__wbg_ptr);
        return ret >>> 0;
    }
    /**
     * @returns {Uint8Array}
     */
    into_pixels() {
        const ptr = this.__destroy_into_raw();
        const ret = wasm.svgraster_into_pixels(ptr);
        var v1 = getArrayU8FromWasm0(ret[0], ret[1]).slice();
        wasm.__wbindgen_free(ret[0], ret[1] * 1, 1);
        return v1;
    }
}
if (Symbol.dispose) SvgRaster.prototype[Symbol.dispose] = SvgRaster.prototype.free;
exports.SvgRaster = SvgRaster;

/**
 * @param {Uint8Array | number[]} bytes
 * @param {number} scale
 * @returns {SvgRaster | undefined}
 */
function decode_svg(bytes, scale) {
    const val2 = +scale;
    const ptr0 = passArray8ToWasm0(bytes, wasm.__wbindgen_malloc);
    const len0 = WASM_VECTOR_LEN;
    const ret = wasm.decode_svg(ptr0, len0, val2);
    return ret === 0 ? undefined : SvgRaster.__wrap(ret);
}
exports.decode_svg = decode_svg;

/**
 * @param {Uint8Array | number[]} bytes
 * @param {number} scale
 * @param {number} width
 * @param {number} height
 * @returns {SvgRaster | undefined}
 */
function decode_svg_at(bytes, scale, width, height) {
    const val2 = +scale;
    const val3 = +width;
    const val4 = +height;
    const ptr0 = passArray8ToWasm0(bytes, wasm.__wbindgen_malloc);
    const len0 = WASM_VECTOR_LEN;
    const ret = wasm.decode_svg_at(ptr0, len0, val2, val3, val4);
    return ret === 0 ? undefined : SvgRaster.__wrap(ret);
}
exports.decode_svg_at = decode_svg_at;

/**
 * @param {Uint8Array | number[]} bytes
 * @param {number} scale
 * @param {number} width
 * @param {number} height
 * @param {SvgFontDatabase} fonts
 * @returns {SvgRaster | undefined}
 */
function decode_svg_at_with_fonts(bytes, scale, width, height, fonts) {
    _assertClass(fonts, SvgFontDatabase);
    const val2 = +scale;
    const val3 = +width;
    const val4 = +height;
    const ptr0 = passArray8ToWasm0(bytes, wasm.__wbindgen_malloc);
    const len0 = WASM_VECTOR_LEN;
    const ret = wasm.decode_svg_at_with_fonts(ptr0, len0, val2, val3, val4, fonts.__wbg_ptr);
    return ret === 0 ? undefined : SvgRaster.__wrap(ret);
}
exports.decode_svg_at_with_fonts = decode_svg_at_with_fonts;

/**
 * @param {Uint8Array | number[]} bytes
 * @param {number} scale
 * @param {SvgFontDatabase} fonts
 * @returns {SvgRaster | undefined}
 */
function decode_svg_with_fonts(bytes, scale, fonts) {
    _assertClass(fonts, SvgFontDatabase);
    const val2 = +scale;
    const ptr0 = passArray8ToWasm0(bytes, wasm.__wbindgen_malloc);
    const len0 = WASM_VECTOR_LEN;
    const ret = wasm.decode_svg_with_fonts(ptr0, len0, val2, fonts.__wbg_ptr);
    return ret === 0 ? undefined : SvgRaster.__wrap(ret);
}
exports.decode_svg_with_fonts = decode_svg_with_fonts;

/**
 * @param {Uint8Array | number[]} bytes
 * @param {number} index
 * @param {string} family
 * @returns {SvgFontFace | undefined}
 */
function load_svg_font(bytes, index, family) {
    const val3 = +index;
    let ptr0, len0, ptr1, len1;
    try {
        ptr0 = passArray8ToWasm0(bytes, wasm.__wbindgen_malloc);
        len0 = WASM_VECTOR_LEN;
        ptr1 = passStringToWasm0(family, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        len1 = WASM_VECTOR_LEN;
    } catch (e) {
        if (ptr1) { wasm.__wbindgen_free(ptr1, len1 * 1, 1); }
        if (ptr0) { wasm.__wbindgen_free(ptr0, len0 * 1, 1); }
        throw e;
    }
    const ret = wasm.load_svg_font(ptr0, len0, val3, ptr1, len1);
    return ret === 0 ? undefined : SvgFontFace.__wrap(ret);
}
exports.load_svg_font = load_svg_font;

/**
 * @param {Uint8Array | number[]} bytes
 * @param {string} id
 * @param {number} width
 * @param {number} height
 * @returns {Float32Array | undefined}
 */
function measure_svg(bytes, id, width, height) {
    const val3 = +width;
    const val4 = +height;
    let ptr0, len0, ptr1, len1;
    try {
        ptr0 = passArray8ToWasm0(bytes, wasm.__wbindgen_malloc);
        len0 = WASM_VECTOR_LEN;
        ptr1 = passStringToWasm0(id, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        len1 = WASM_VECTOR_LEN;
    } catch (e) {
        if (ptr1) { wasm.__wbindgen_free(ptr1, len1 * 1, 1); }
        if (ptr0) { wasm.__wbindgen_free(ptr0, len0 * 1, 1); }
        throw e;
    }
    const ret = wasm.measure_svg(ptr0, len0, ptr1, len1, val3, val4);
    let v5;
    if (ret[0] !== 0) {
        v5 = getArrayF32FromWasm0(ret[0], ret[1]).slice();
        wasm.__wbindgen_free(ret[0], ret[1] * 4, 4);
    }
    return v5;
}
exports.measure_svg = measure_svg;

/**
 * @param {Uint8Array | number[]} bytes
 * @param {string} id
 * @param {number} width
 * @param {number} height
 * @param {SvgFontDatabase} fonts
 * @returns {Float32Array | undefined}
 */
function measure_svg_with_fonts(bytes, id, width, height, fonts) {
    _assertClass(fonts, SvgFontDatabase);
    const val3 = +width;
    const val4 = +height;
    let ptr0, len0, ptr1, len1;
    try {
        ptr0 = passArray8ToWasm0(bytes, wasm.__wbindgen_malloc);
        len0 = WASM_VECTOR_LEN;
        ptr1 = passStringToWasm0(id, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        len1 = WASM_VECTOR_LEN;
    } catch (e) {
        if (ptr1) { wasm.__wbindgen_free(ptr1, len1 * 1, 1); }
        if (ptr0) { wasm.__wbindgen_free(ptr0, len0 * 1, 1); }
        throw e;
    }
    const ret = wasm.measure_svg_with_fonts(ptr0, len0, ptr1, len1, val3, val4, fonts.__wbg_ptr);
    let v5;
    if (ret[0] !== 0) {
        v5 = getArrayF32FromWasm0(ret[0], ret[1]).slice();
        wasm.__wbindgen_free(ret[0], ret[1] * 4, 4);
    }
    return v5;
}
exports.measure_svg_with_fonts = measure_svg_with_fonts;

/**
 * @param {string} data
 * @param {number} distance
 * @returns {Float64Array | undefined}
 */
function svg_path_metrics(data, distance) {
    const val2 = +distance;
    const ptr0 = passStringToWasm0(data, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
    const len0 = WASM_VECTOR_LEN;
    const ret = wasm.svg_path_metrics(ptr0, len0, val2);
    let v3;
    if (ret[0] !== 0) {
        v3 = getArrayF64FromWasm0(ret[0], ret[1]).slice();
        wasm.__wbindgen_free(ret[0], ret[1] * 8, 8);
    }
    return v3;
}
exports.svg_path_metrics = svg_path_metrics;
function __wbg_get_imports() {
    const import0 = {
        __proto__: null,
        __wbg___wbindgen_throw_4c88d8bf264fd984: function(arg0, arg1) {
            throw new Error(getStringFromWasm0(arg0, arg1));
        },
        __wbindgen_init_externref_table: function() {
            const table = wasm.__wbindgen_externrefs;
            table.set(0, undefined);
            table.set(1024, undefined);
            table.set(1025, null);
            table.set(1026, true);
            table.set(1027, false);
        },
    };
    return {
        __proto__: null,
        "./raster_bg.js": import0,
    };
}

const SvgFontDatabaseFinalization = (typeof FinalizationRegistry === 'undefined')
    ? { register: () => {}, unregister: () => {} }
    : new FinalizationRegistry(ptr => wasm.__wbg_svgfontdatabase_free(ptr, 1));
const SvgFontFaceFinalization = (typeof FinalizationRegistry === 'undefined')
    ? { register: () => {}, unregister: () => {} }
    : new FinalizationRegistry(ptr => wasm.__wbg_svgfontface_free(ptr, 1));
const SvgRasterFinalization = (typeof FinalizationRegistry === 'undefined')
    ? { register: () => {}, unregister: () => {} }
    : new FinalizationRegistry(ptr => wasm.__wbg_svgraster_free(ptr, 1));

function _assertClass(instance, klass) {
    if (!(instance instanceof klass)) {
        throw new Error(`expected instance of ${klass.name}`);
    }
}

function getArrayF32FromWasm0(ptr, len) {
    ptr = ptr >>> 0;
    return getFloat32ArrayMemory0().subarray(ptr / 4, ptr / 4 + len);
}

function getArrayF64FromWasm0(ptr, len) {
    ptr = ptr >>> 0;
    return getFloat64ArrayMemory0().subarray(ptr / 8, ptr / 8 + len);
}

function getArrayU8FromWasm0(ptr, len) {
    ptr = ptr >>> 0;
    return getUint8ArrayMemory0().subarray(ptr / 1, ptr / 1 + len);
}

let cachedFloat32ArrayMemory0 = null;
function getFloat32ArrayMemory0() {
    if (cachedFloat32ArrayMemory0 === null || cachedFloat32ArrayMemory0.byteLength === 0) {
        cachedFloat32ArrayMemory0 = new Float32Array(wasm.memory.buffer);
    }
    return cachedFloat32ArrayMemory0;
}

let cachedFloat64ArrayMemory0 = null;
function getFloat64ArrayMemory0() {
    if (cachedFloat64ArrayMemory0 === null || cachedFloat64ArrayMemory0.byteLength === 0) {
        cachedFloat64ArrayMemory0 = new Float64Array(wasm.memory.buffer);
    }
    return cachedFloat64ArrayMemory0;
}

function getStringFromWasm0(ptr, len) {
    ptr = ptr >>> 0;
    return decodeText(getUint8ArrayMemory0().subarray(ptr, ptr + len));
}

let cachedUint8ArrayMemory0 = null;
function getUint8ArrayMemory0() {
    if (cachedUint8ArrayMemory0 === null || cachedUint8ArrayMemory0.byteLength === 0) {
        cachedUint8ArrayMemory0 = new Uint8Array(wasm.memory.buffer);
    }
    return cachedUint8ArrayMemory0;
}

function passArray8ToWasm0(arg, malloc) {
    const ptr = malloc(arg.length * 1, 1) >>> 0;
    getUint8ArrayMemory0().set(arg, ptr / 1);
    WASM_VECTOR_LEN = arg.length;
    return ptr;
}

function passStringToWasm0(arg, malloc, realloc) {
    if (realloc === undefined) {
        const buf = cachedTextEncoder.encode(arg);
        const ptr = malloc(buf.length, 1) >>> 0;
        getUint8ArrayMemory0().subarray(ptr, ptr + buf.length).set(buf);
        WASM_VECTOR_LEN = buf.length;
        return ptr;
    }

    let len = arg.length;
    let ptr = malloc(len, 1) >>> 0;

    const mem = getUint8ArrayMemory0();

    let offset = 0;

    for (; offset < len; offset++) {
        const code = arg.charCodeAt(offset);
        if (code > 0x7F) break;
        mem[ptr + offset] = code;
    }
    if (offset !== len) {
        if (offset !== 0) {
            arg = arg.slice(offset);
        }
        ptr = realloc(ptr, len, len = offset + arg.length * 3, 1) >>> 0;
        const view = getUint8ArrayMemory0().subarray(ptr + offset, ptr + len);
        const ret = cachedTextEncoder.encodeInto(arg, view);

        offset += ret.written;
        ptr = realloc(ptr, len, offset, 1) >>> 0;
    }

    WASM_VECTOR_LEN = offset;
    return ptr;
}

let cachedTextDecoder = new TextDecoder('utf-8', { ignoreBOM: true });
cachedTextDecoder.decode();
function decodeText(bytes) {
    return cachedTextDecoder.decode(bytes);
}

const cachedTextEncoder = new TextEncoder();

if (!('encodeInto' in cachedTextEncoder)) {
    cachedTextEncoder.encodeInto = function (arg, view) {
        const buf = cachedTextEncoder.encode(arg);
        view.set(buf);
        return {
            read: arg.length,
            written: buf.length
        };
    };
}

let WASM_VECTOR_LEN = 0;

const wasmPath = `${__dirname}/raster_bg.wasm`;
const wasmBytes = require('fs').readFileSync(wasmPath);
const wasmModule = new WebAssembly.Module(wasmBytes);
let wasmInstance = new WebAssembly.Instance(wasmModule, __wbg_get_imports());
let wasm = wasmInstance.exports;
wasm.__wbindgen_start();
