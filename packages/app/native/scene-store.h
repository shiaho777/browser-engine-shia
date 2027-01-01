#pragma once
#include <SDL3/SDL.h>
#ifdef __APPLE__
#include <CoreVideo/CoreVideo.h>
#include <sys/types.h>
CVPixelBufferRef shia_import_frame(int fd, off_t offset, size_t width, size_t height);
#endif

typedef struct {
  SDL_Surface *cpu;
#ifdef __APPLE__
  CVPixelBufferRef metal;
#endif
  SDL_PixelFormat format;
  int width, height;
} SceneStore;

static bool scene_software(SDL_Renderer *renderer) {
  const char *name = SDL_GetRendererName(renderer);
  return name && !SDL_strcmp(name, "software");
}

static void scene_drop(SceneStore *store) {
  if (!store) return;
#ifdef __APPLE__
  const bool mapped = store->cpu && store->metal;
#endif
  SDL_DestroySurface(store->cpu);
#ifdef __APPLE__
  if (store->metal) {
    if (mapped) CVPixelBufferUnlockBaseAddress(store->metal, 0);
    CVPixelBufferRelease(store->metal);
  }
#endif
  SDL_free(store);
}

static bool scene_attach(SceneStore *store, SDL_Renderer *renderer, SDL_Texture **texture) {
  if (store->cpu && scene_software(renderer)) return true;
#ifdef __APPLE__
  if (!store->metal) return false;
  if (scene_software(renderer)) {
    if (CVPixelBufferLockBaseAddress(store->metal, 0) != kCVReturnSuccess) return false;
    void *base = CVPixelBufferGetBaseAddress(store->metal);
    const size_t pitch = CVPixelBufferGetBytesPerRow(store->metal);
    SDL_Surface *surface = base && pitch <= SDL_MAX_SINT32 ?
      SDL_CreateSurfaceFrom(store->width, store->height, store->format, base, (int)pitch) : NULL;
    if (!surface || !SDL_SetSurfaceBlendMode(surface, SDL_BLENDMODE_NONE)) {
      SDL_DestroySurface(surface);
      CVPixelBufferUnlockBaseAddress(store->metal, 0);
      return false;
    }
    store->cpu = surface;
    return true;
  }
  const char *name = SDL_GetRendererName(renderer);
  if (!name || SDL_strcmp(name, "metal")) return false;
  if (store->cpu) {
    SDL_DestroySurface(store->cpu);
    store->cpu = NULL;
    CVPixelBufferUnlockBaseAddress(store->metal, 0);
  }
  const SDL_PropertiesID props = SDL_CreateProperties();
  if (!props) return false;
  const bool ready = SDL_SetNumberProperty(props, SDL_PROP_TEXTURE_CREATE_FORMAT_NUMBER, store->format) &&
    SDL_SetNumberProperty(props, SDL_PROP_TEXTURE_CREATE_ACCESS_NUMBER, SDL_TEXTUREACCESS_STATIC) &&
    SDL_SetNumberProperty(props, SDL_PROP_TEXTURE_CREATE_WIDTH_NUMBER, store->width) &&
    SDL_SetNumberProperty(props, SDL_PROP_TEXTURE_CREATE_HEIGHT_NUMBER, store->height) &&
    SDL_SetPointerProperty(props, SDL_PROP_TEXTURE_CREATE_METAL_PIXELBUFFER_POINTER, store->metal);
  SDL_Texture *view = ready ? SDL_CreateTextureWithProperties(renderer, props) : NULL;
  SDL_DestroyProperties(props);
  if (!view || view->format != store->format || !SDL_SetTextureBlendMode(view, SDL_BLENDMODE_NONE)) {
    SDL_DestroyTexture(view);
    return false;
  }
  *texture = view;
  return true;
#else
  (void)texture;
  return false;
#endif
}

static SceneStore *scene_create(SDL_Renderer *renderer, int width, int height, SDL_Texture **texture) {
  SceneStore *store = SDL_calloc(1, sizeof *store);
  if (!store) return NULL;
  store->format = SDL_PIXELFORMAT_RGBA32;
  store->width = width;
  store->height = height;
  if (scene_software(renderer)) {
    store->cpu = SDL_CreateSurface(width, height, SDL_PIXELFORMAT_RGBA32);
    if (store->cpu && SDL_SetSurfaceBlendMode(store->cpu, SDL_BLENDMODE_NONE)) return store;
  }
#ifdef __APPLE__
  else if (SDL_GetRendererName(renderer) && !SDL_strcmp(SDL_GetRendererName(renderer), "metal")) {
    CFDictionaryRef empty = CFDictionaryCreate(NULL, NULL, NULL, 0, NULL, NULL);
    if (empty) {
      const void *keys[] = { kCVPixelBufferIOSurfacePropertiesKey, kCVPixelBufferMetalCompatibilityKey };
      const void *values[] = { empty, kCFBooleanTrue };
      CFDictionaryRef options = CFDictionaryCreate(NULL, keys, values, 2,
        &kCFTypeDictionaryKeyCallBacks, &kCFTypeDictionaryValueCallBacks);
      CFRelease(empty);
      if (options) {
        if (CVPixelBufferCreate(NULL, width, height, kCVPixelFormatType_32BGRA, options, &store->metal) == kCVReturnSuccess &&
            CVPixelBufferGetIOSurface(store->metal) && CVPixelBufferGetBytesPerRow(store->metal) >= (size_t)width * 4) {
          for (int i = 0; i < 2; ++i) {
            store->format = i ? SDL_PIXELFORMAT_BGRA32 : SDL_PIXELFORMAT_RGBA32;
            if (scene_attach(store, renderer, texture)) {
              CFRelease(options);
              return store;
            }
          }
        }
        CFRelease(options);
      }
    }
  }
#endif
  scene_drop(store);
  return NULL;
}

static Uint8 *scene_lock(SceneStore *store, size_t *pitch) {
  if (store->cpu) {
    *pitch = store->cpu->pitch;
    return store->cpu->pixels;
  }
#ifdef __APPLE__
  if (CVPixelBufferLockBaseAddress(store->metal, 0) == kCVReturnSuccess) {
    *pitch = CVPixelBufferGetBytesPerRow(store->metal);
    Uint8 *base = CVPixelBufferGetBaseAddress(store->metal);
    if (base) return base;
    CVPixelBufferUnlockBaseAddress(store->metal, 0);
  }
#endif
  return NULL;
}

static void scene_unlock(SceneStore *store) {
#ifdef __APPLE__
  if (store->metal && !store->cpu) CVPixelBufferUnlockBaseAddress(store->metal, 0);
#else
  (void)store;
#endif
}

static bool scene_write(SceneStore *store, const Uint8 *pixels, const SDL_Rect *rects, const size_t *offsets, Uint32 count) {
  size_t pitch;
  Uint8 *base = scene_lock(store, &pitch);
  if (!base) return false;
  for (Uint32 i = 0; i < count; ++i) {
    const SDL_Rect r = rects[i];
    const size_t bytes = (size_t)r.w * 4;
    Uint8 *target = base + r.y * pitch + (size_t)r.x * 4;
    const Uint8 *source = pixels + offsets[i];
    if (store->format != SDL_PIXELFORMAT_RGBA32) {
      if (!SDL_ConvertPixels(r.w, r.h, SDL_PIXELFORMAT_RGBA32, source, (int)bytes, store->format, target, (int)pitch)) {
        scene_unlock(store);
        return false;
      }
    } else if (bytes == pitch) SDL_memcpy(target, source, bytes * r.h);
    else for (int y = 0; y < r.h; ++y) SDL_memcpy(target + y * pitch, source + y * bytes, bytes);
  }
  scene_unlock(store);
  return true;
}

static bool scene_blit(SDL_Renderer *renderer, SDL_Window *window, SDL_Surface *source, int row, int toolbar) {
  if (!SDL_FlushRenderer(renderer)) return false;
  SDL_Surface *target = SDL_GetWindowSurface(window);
  if (!target || target->h <= toolbar) return false;
  const int height = target->h - toolbar;
  const int split = (int)(((Sint64)(source->h - row) * height + source->h / 2) / source->h);
  SDL_Rect top = { 0, row, source->w, source->h - row }, first = { 0, toolbar, target->w, split };
  SDL_Rect bottom = { 0, 0, source->w, row }, second = { 0, toolbar + split, target->w, height - split };
  if (target->w == source->w && height == source->h)
    return SDL_BlitSurface(source, &top, target, &first) && (!row || SDL_BlitSurface(source, &bottom, target, &second));
  return (!split || SDL_BlitSurfaceScaled(source, &top, target, &first, SDL_SCALEMODE_LINEAR)) &&
    (split == height || SDL_BlitSurfaceScaled(source, &bottom, target, &second, SDL_SCALEMODE_LINEAR));
}
