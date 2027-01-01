#include <CoreFoundation/CoreFoundation.h>
#include <CoreGraphics/CoreGraphics.h>
#include <CoreText/CoreText.h>
#include <fcntl.h>
#include <limits.h>
#include <math.h>
#include <node_api.h>
#include <stdatomic.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>
#include <sys/stat.h>

static void unmap_font(napi_env env, void *data, void *size) {
  (void)env;
  munmap(data, (size_t)size);
}

typedef struct {
  void *data;
  size_t size;
  atomic_uint owners;
} FontWindow;

static void release_window(FontWindow *window) {
  if (atomic_fetch_sub(&window->owners, 1) == 1) {
    if (window->data) munmap(window->data, window->size);
    free(window);
  }
}

static void finalize_window(napi_env env, void *data, void *hint) {
  (void)env;
  (void)data;
  release_window(hint);
}

static napi_value visit_system_font(napi_env env, napi_value callback, void *data, size_t size, napi_value empty) {
  FontWindow *window = malloc(sizeof(*window));
  napi_value buffer, result;
  if (!window) {
    munmap(data, size);
    return empty;
  }
  window->data = data;
  window->size = size;
  atomic_init(&window->owners, 2);
  if (napi_create_external_arraybuffer(env, data, size, finalize_window, window, &buffer) != napi_ok) {
    munmap(data, size);
    free(window);
    return empty;
  }
  napi_status status = napi_call_function(env, empty, callback, 1, &buffer, &result);
  bool detached = false;
  if (status == napi_ok && napi_is_detached_arraybuffer(env, buffer, &detached) == napi_ok &&
      !detached && napi_detach_arraybuffer(env, buffer) == napi_ok) {
    munmap(data, size);
    window->data = NULL;
  }
  release_window(window);
  return status == napi_ok ? result : NULL;
}

static napi_value map_system_font(napi_env env, napi_callback_info info) {
  napi_value empty, args[2], buffer;
  napi_get_undefined(env, &empty);
  size_t count = 2;
  int32_t fd;
  struct stat statbuf;
  char path[PATH_MAX];
  static const char root[] = "/System/Library/Fonts/";
  if (napi_get_cb_info(env, info, &count, args, NULL, NULL) != napi_ok || count < 1 ||
      napi_get_value_int32(env, args[0], &fd) != napi_ok || fd < 0 ||
      fstat(fd, &statbuf) != 0 || !S_ISREG(statbuf.st_mode) || statbuf.st_uid != 0 ||
      (statbuf.st_mode & 0022) || statbuf.st_size < 128 * 1024 || statbuf.st_size > 256 * 1024 * 1024 ||
      fcntl(fd, F_GETPATH, path) < 0 || strncmp(path, root, sizeof(root) - 1) != 0) return empty;
  const size_t length = (size_t)statbuf.st_size;
  void *data = mmap(NULL, length, PROT_READ | PROT_WRITE, MAP_PRIVATE, fd, 0);
  if (data == MAP_FAILED) return empty;
  if (count == 2) return visit_system_font(env, args[1], data, length, empty);
  if (napi_create_external_arraybuffer(env, data, length, unmap_font, (void *)length, &buffer) != napi_ok) {
    munmap(data, length);
    return empty;
  }
  return buffer;
}

static CFStringRef read_string(napi_env env, napi_value value) {
  size_t length = 0;
  if (napi_get_value_string_utf16(env, value, NULL, 0, &length) != napi_ok) return NULL;
  char16_t *buffer = malloc((length + 1) * sizeof(*buffer));
  if (buffer == NULL) return NULL;
  CFStringRef string = NULL;
  if (napi_get_value_string_utf16(env, value, buffer, length + 1, &length) == napi_ok) {
    string = CFStringCreateWithCharacters(kCFAllocatorDefault, (const UniChar *)buffer, (CFIndex)length);
  }
  free(buffer);
  return string;
}

static void set_string(napi_env env, napi_value object, const char *key, CFStringRef string) {
  if (string == NULL) return;
  CFIndex length = CFStringGetLength(string);
  UniChar *buffer = malloc((length + 1) * sizeof(*buffer));
  if (buffer == NULL) return;
  CFStringGetCharacters(string, CFRangeMake(0, length), buffer);
  napi_value value;
  if (napi_create_string_utf16(env, (const char16_t *)buffer, (size_t)length, &value) == napi_ok) {
    napi_set_named_property(env, object, key, value);
  }
  free(buffer);
}

static napi_value match_font(napi_env env, napi_callback_info info) {
  napi_value output, args[3];
  napi_get_undefined(env, &output);
  size_t count = 3;
  if (napi_get_cb_info(env, info, &count, args, NULL, NULL) != napi_ok || count != 3) return output;

  CFStringRef base_name = read_string(env, args[0]);
  CFStringRef text = read_string(env, args[1]);
  CFStringRef language = read_string(env, args[2]);
  CTFontRef base = NULL;
  CTFontRef chosen = NULL;
  CFStringRef postscript = NULL;
  CFStringRef family = NULL;
  CFStringRef path = NULL;
  CFTypeRef url = NULL;
  if (base_name == NULL || text == NULL || language == NULL) goto done;

  CFStringRef locale = CFStringGetLength(language) > 0 ? language : NULL;
  base = CFStringGetLength(base_name) == 0 || CFStringHasPrefix(base_name, CFSTR(".SFNS"))
    ? CTFontCreateUIFontForLanguage(kCTFontUIFontSystem, 0, locale)
    : CTFontCreateWithName(base_name, 0, NULL);
  if (base == NULL) goto done;
  const CFIndex length = CFStringGetLength(text);
  chosen = length > 0 ? CTFontCreateForStringWithLanguage(base, text, CFRangeMake(0, length), locale)
    : (CTFontRef)CFRetain(base);
  if (chosen == NULL) goto done;
  url = CTFontCopyAttribute(chosen, kCTFontURLAttribute);
  if (url == NULL || CFGetTypeID(url) != CFURLGetTypeID()) goto done;
  path = CFURLCopyFileSystemPath((CFURLRef)url, kCFURLPOSIXPathStyle);
  postscript = CTFontCopyPostScriptName(chosen);
  family = CTFontCopyFamilyName(chosen);
  if (path == NULL || postscript == NULL || family == NULL) goto done;
  if (CFEqual(postscript, CFSTR("LastResort")) || CFEqual(postscript, CFSTR(".LastResort"))) goto done;
  if (napi_create_object(env, &output) != napi_ok) goto done;
  set_string(env, output, "path", path);
  set_string(env, output, "postscriptName", postscript);
  set_string(env, output, "family", family);

done:
  if (path != NULL) CFRelease(path);
  if (postscript != NULL) CFRelease(postscript);
  if (family != NULL) CFRelease(family);
  if (url != NULL) CFRelease(url);
  if (chosen != NULL) CFRelease(chosen);
  if (base != NULL) CFRelease(base);
  if (language != NULL) CFRelease(language);
  if (text != NULL) CFRelease(text);
  if (base_name != NULL) CFRelease(base_name);
  return output;
}

static void release_raster_font(napi_env env, void *font, void *hint) {
  (void)env;
  (void)hint;
  CFRelease(font);
}

static CTFontRef varied_font(napi_env env, CTFontRef font, napi_value axes) {
  uint32_t count;
  if (napi_get_array_length(env, axes, &count) != napi_ok || count > 128 || count % 2 != 0) return NULL;
  if (count == 0) return (CTFontRef)CFRetain(font);

  CTFontRef result = NULL;
  CFMutableDictionaryRef values = CFDictionaryCreateMutable(
    NULL, count / 2, &kCFTypeDictionaryKeyCallBacks, &kCFTypeDictionaryValueCallBacks
  );
  if (values == NULL) return NULL;
  for (uint32_t i = 0; i < count; i += 2) {
    napi_value key_arg, value_arg;
    int32_t tag;
    double value;
    if (napi_get_element(env, axes, i, &key_arg) != napi_ok ||
        napi_get_value_int32(env, key_arg, &tag) != napi_ok ||
        napi_get_element(env, axes, i + 1, &value_arg) != napi_ok ||
        napi_get_value_double(env, value_arg, &value) != napi_ok || !isfinite(value)) goto done;
    CFNumberRef axis = CFNumberCreate(NULL, kCFNumberSInt32Type, &tag);
    CFNumberRef coordinate = CFNumberCreate(NULL, kCFNumberDoubleType, &value);
    if (axis != NULL && coordinate != NULL) CFDictionarySetValue(values, axis, coordinate);
    if (axis != NULL) CFRelease(axis);
    if (coordinate != NULL) CFRelease(coordinate);
  }
  if (CFDictionaryGetCount(values) != count / 2) goto done;
  const void *attribute_keys[] = { kCTFontVariationAttribute };
  const void *attribute_values[] = { values };
  CFDictionaryRef attributes = CFDictionaryCreate(
    NULL, attribute_keys, attribute_values, 1, &kCFTypeDictionaryKeyCallBacks, &kCFTypeDictionaryValueCallBacks
  );
  if (attributes == NULL) goto done;
  CTFontDescriptorRef descriptor = CTFontDescriptorCreateWithAttributes(attributes);
  CFRelease(attributes);
  if (descriptor == NULL) goto done;
  result = CTFontCreateCopyWithAttributes(font, 0, NULL, descriptor);
  CFRelease(descriptor);
  if (result == NULL) goto done;

  CFDictionaryRef applied = CTFontCopyVariation(result);
  const void *tags[64], *coordinates[64];
  CFDictionaryGetKeysAndValues(values, tags, coordinates);
  bool usable = applied != NULL;
  for (uint32_t i = 0; usable && i < count / 2; i++) {
    double expected, actual;
    CFNumberRef chosen = CFDictionaryGetValue(applied, tags[i]);
    usable = chosen != NULL && CFNumberGetValue(coordinates[i], kCFNumberDoubleType, &expected) &&
      CFNumberGetValue(chosen, kCFNumberDoubleType, &actual) && fabs(expected - actual) <= 1.0 / 8192;
  }
  if (applied != NULL) CFRelease(applied);
  if (!usable) {
    CFRelease(result);
    result = NULL;
  }

done:
  CFRelease(values);
  return result;
}

static bool font_has_identity(CTFontRef font, CFStringRef path, CFStringRef name, uint32_t units, uint32_t glyph_count) {
  if (CTFontGetUnitsPerEm(font) != units || CTFontGetGlyphCount(font) != glyph_count) return false;
  CFStringRef font_name = CTFontCopyPostScriptName(font);
  CFTypeRef url = CTFontCopyAttribute(font, kCTFontURLAttribute);
  CFStringRef font_path = url != NULL && CFGetTypeID(url) == CFURLGetTypeID()
    ? CFURLCopyFileSystemPath(url, kCFURLPOSIXPathStyle) : NULL;
  bool matches = font_name != NULL && font_path != NULL && CFEqual(font_name, name) && CFEqual(font_path, path);
  if (font_name != NULL) CFRelease(font_name);
  if (font_path != NULL) CFRelease(font_path);
  if (url != NULL) CFRelease(url);
  return matches;
}

static CTFontRef without_tracking(CTFontRef font) {
  int zero = 0;
  CFNumberRef value = CFNumberCreate(NULL, kCFNumberIntType, &zero);
  if (value == NULL) return NULL;
  const void *keys[] = { CFSTR("NSCTFontUnscaledTrackingAttribute") };
  const void *values[] = { value };
  CFDictionaryRef attributes = CFDictionaryCreate(
    NULL, keys, values, 1, &kCFTypeDictionaryKeyCallBacks, &kCFTypeDictionaryValueCallBacks
  );
  CFRelease(value);
  if (attributes == NULL) return NULL;
  CTFontDescriptorRef descriptor = CTFontDescriptorCreateWithAttributes(attributes);
  CFRelease(attributes);
  if (descriptor == NULL) return NULL;
  CTFontRef result = CTFontCreateCopyWithAttributes(font, 0, NULL, descriptor);
  CFRelease(descriptor);
  return result;
}

static napi_value create_raster_font(napi_env env, napi_callback_info info) {
  napi_value output, args[7];
  napi_get_undefined(env, &output);
  size_t count = 7;
  uint32_t units, glyph_count;
  double size;
  if (napi_get_cb_info(env, info, &count, args, NULL, NULL) != napi_ok || count < 6 ||
      napi_get_value_uint32(env, args[2], &units) != napi_ok ||
      napi_get_value_uint32(env, args[3], &glyph_count) != napi_ok ||
      napi_get_value_double(env, args[4], &size) != napi_ok || !isfinite(size) || size <= 0 || size > 1024) return output;

  bool suppress_tracking = false;
  if (count > 6 && napi_get_value_bool(env, args[6], &suppress_tracking) != napi_ok) return output;
  CFStringRef path = read_string(env, args[0]);
  CFStringRef name = read_string(env, args[1]);
  if (path != NULL && name != NULL) {
    CTFontRef font = CFStringHasPrefix(name, CFSTR(".SFNS"))
      ? CTFontCreateUIFontForLanguage(kCTFontUIFontSystem, size, NULL)
      : CTFontCreateWithName(name, size, NULL);
    if (font != NULL) {
      if (font_has_identity(font, path, name, units, glyph_count)) {
        CTFontRef instance = varied_font(env, font, args[5]);
        if (instance != NULL && suppress_tracking) {
          CTFontRef adjusted = without_tracking(instance);
          CFRelease(instance);
          instance = adjusted;
        }
        if (instance != NULL) {
          napi_value external;
          if (napi_create_external(env, (void *)instance, release_raster_font, NULL, &external) == napi_ok) {
            output = external;
          } else {
            CFRelease(instance);
          }
        }
      }
      CFRelease(font);
    }
  }
  if (path != NULL) CFRelease(path);
  if (name != NULL) CFRelease(name);
  return output;
}

static napi_value glyph_advance(napi_env env, napi_callback_info info) {
  napi_value output, args[2];
  napi_get_undefined(env, &output);
  size_t count = 2;
  void *handle;
  uint32_t glyph_id;
  if (napi_get_cb_info(env, info, &count, args, NULL, NULL) != napi_ok || count != 2 ||
      napi_get_value_external(env, args[0], &handle) != napi_ok || handle == NULL ||
      napi_get_value_uint32(env, args[1], &glyph_id) != napi_ok || glyph_id > UINT16_MAX) return output;
  CTFontRef font = (CTFontRef)handle;
  if (glyph_id >= (uint32_t)CTFontGetGlyphCount(font)) return output;
  CGGlyph glyph = (CGGlyph)glyph_id;
  CGSize advance;
  CTFontGetAdvancesForGlyphs(font, kCTFontOrientationHorizontal, &glyph, &advance, 1);
  if (isfinite(advance.width)) napi_create_double(env, advance.width, &output);
  return output;
}

static void set_number(napi_env env, napi_value object, const char *name, double number) {
  napi_value value;
  if (napi_create_double(env, number, &value) == napi_ok) napi_set_named_property(env, object, name, value);
}

typedef struct {
  CGContextRef context;
} RasterScratch;

static void release_scratch(napi_env env, void *data, void *hint) {
  (void)env;
  (void)hint;
  RasterScratch *scratch = data;
  if (scratch->context != NULL) CGContextRelease(scratch->context);
  free(scratch);
}

static CGContextRef create_bitmap(size_t width, size_t height) {
  CGColorSpaceRef space = CGColorSpaceCreateWithName(kCGColorSpaceSRGB);
  if (space == NULL) return NULL;
  CGContextRef context = CGBitmapContextCreate(NULL, width, height, 8, width * 4, space, kCGImageAlphaNoneSkipLast);
  CGColorSpaceRelease(space);
  if (context == NULL) return NULL;
  CGContextSetAllowsAntialiasing(context, true);
  CGContextSetShouldAntialias(context, true);
  CGContextSetAllowsFontSmoothing(context, true);
  CGContextSetShouldSmoothFonts(context, true);
  CGContextSetAllowsFontSubpixelPositioning(context, true);
  CGContextSetShouldSubpixelPositionFonts(context, true);
  CGContextSetAllowsFontSubpixelQuantization(context, false);
  CGContextSetShouldSubpixelQuantizeFonts(context, false);
  return context;
}

static napi_value raster_glyph(napi_env env, napi_callback_info info) {
  napi_value output, args[3];
  napi_get_undefined(env, &output);
  size_t count = 3;
  void *handle;
  uint32_t glyph_id;
  double subpixel_x;
  void *data = NULL;
  if (napi_get_cb_info(env, info, &count, args, NULL, &data) != napi_ok || count != 3 ||
      napi_get_value_external(env, args[0], &handle) != napi_ok || handle == NULL ||
      napi_get_value_uint32(env, args[1], &glyph_id) != napi_ok || glyph_id > UINT16_MAX ||
      napi_get_value_double(env, args[2], &subpixel_x) != napi_ok || !isfinite(subpixel_x) || fabs(subpixel_x) > 0.5) return output;

  CTFontRef font = handle;
  if (glyph_id >= (uint32_t)CTFontGetGlyphCount(font)) return output;
  CGGlyph glyph = (CGGlyph)glyph_id;
  CGRect bounds = CTFontGetBoundingRectsForGlyphs(font, kCTFontOrientationHorizontal, &glyph, NULL, 1);
  if (CGRectIsEmpty(bounds) || CGRectIsInfinite(bounds)) return output;
  double left = floor(CGRectGetMinX(bounds) + subpixel_x) - 2;
  double right = ceil(CGRectGetMaxX(bounds) + subpixel_x) + 2;
  double top = ceil(CGRectGetMaxY(bounds)) + 2;
  double bottom = floor(CGRectGetMinY(bounds)) - 2;
  double w = right - left;
  double h = top - bottom;
  if (!(w > 0 && h > 0 && w <= 2048 && h <= 2048 && w * h <= (1 << 18))) return output;

  size_t width = (size_t)w, height = (size_t)h;
  RasterScratch *scratch = data;
  const size_t side = 64;
  bool shared = scratch != NULL && width <= side && height <= side;
  CGContextRef context;
  if (shared) {
    if (scratch->context == NULL) scratch->context = create_bitmap(side, side);
    context = scratch->context;
  } else {
    context = create_bitmap(width, height);
  }
  if (context == NULL) return output;
  size_t stride = CGBitmapContextGetBytesPerRow(context);
  size_t y_offset = shared ? side - height : 0;
  if (shared) {
    CGContextSaveGState(context);
    CGContextSetTextMatrix(context, CGAffineTransformIdentity);
  }
  CGContextSetRGBFillColor(context, 1, 1, 1, 1);
  CGContextFillRect(context, CGRectMake(0, y_offset, width, height));
  CGContextSetRGBFillColor(context, 0, 0, 0, 1);
  CGPoint origin = CGPointMake(subpixel_x - left, y_offset - bottom);
  CTFontDrawGlyphs(font, &glyph, &origin, 1, context);

  const uint8_t *pixels = CGBitmapContextGetData(context);
  napi_value buffer, coverage;
  void *samples;
  if (pixels != NULL &&
      napi_create_arraybuffer(env, width * height, &samples, &buffer) == napi_ok &&
      napi_create_typedarray(env, napi_uint8_array, width * height, buffer, 0, &coverage) == napi_ok &&
      napi_create_object(env, &output) == napi_ok) {
    uint8_t *mask = samples;
    for (size_t y = 0; y < height; y++) {
      const uint8_t *row = pixels + y * stride;
      for (size_t x = 0; x < width; x++) {
        const uint8_t *pixel = row + x * 4;
        unsigned luma = (54 * pixel[0] + 183 * pixel[1] + 19 * pixel[2] + 128) >> 8;
        mask[y * width + x] = (uint8_t)(255 - luma);
      }
    }
    set_number(env, output, "width", width);
    set_number(env, output, "height", height);
    set_number(env, output, "left", left);
    set_number(env, output, "top", top);
    napi_set_named_property(env, output, "coverage", coverage);
  }
  if (shared) CGContextRestoreGState(context);
  else CGContextRelease(context);
  return output;
}

static void expose(napi_env env, napi_value exports, const char *name, napi_callback callback) {
  napi_value handler;
  if (napi_create_function(env, name, NAPI_AUTO_LENGTH, callback, NULL, &handler) == napi_ok) {
    napi_set_named_property(env, exports, name, handler);
  }
}

static napi_value initialize(napi_env env, napi_value exports) {
  expose(env, exports, "mapSystemFont", map_system_font);
  expose(env, exports, "visitSystemFont", map_system_font);
  expose(env, exports, "matchFont", match_font);
  expose(env, exports, "createRasterFont", create_raster_font);
  RasterScratch *scratch = calloc(1, sizeof(*scratch));
  napi_value raster;
  if (scratch != NULL &&
      napi_create_function(env, "rasterGlyph", NAPI_AUTO_LENGTH, raster_glyph, scratch, &raster) == napi_ok &&
      napi_add_finalizer(env, raster, scratch, release_scratch, NULL, NULL) == napi_ok) {
    napi_set_named_property(env, exports, "rasterGlyph", raster);
  } else {
    free(scratch);
    expose(env, exports, "rasterGlyph", raster_glyph);
  }
  expose(env, exports, "glyphAdvance", glyph_advance);
  return exports;
}

NAPI_MODULE(NODE_GYP_MODULE_NAME, initialize)
