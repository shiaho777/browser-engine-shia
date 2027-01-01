#include <sys/utsname.h>

typedef struct {
  int width, height;
  Uint32 first_row;
  bool base;
  Uint8 hash[32];
} HomeFrame;

#ifdef SHIA_COMPILED_HOME
#include "home-program.h"
#endif

static const HomeFrame *home_frame(SDL_Window *window, const Uint8 *hash) {
#ifdef SHIA_COMPILED_HOME
  int w, h, pw, ph;
  if (!SDL_GetWindowSize(window, &w, &h) || w != 960 || h != 720 ||
      !SDL_GetWindowSizeInPixels(window, &pw, &ph) || pw * h != ph * w) return NULL;
  if (!hash) {
    struct utsname kernel;
    if (uname(&kernel) || SDL_strcmp(kernel.release, SHIA_HOME_RELEASE)) return NULL;
  }
  for (size_t i = 0; i < SDL_arraysize(home_frames); ++i) {
    const HomeFrame *frame = &home_frames[i];
    if (frame->width == pw && (hash ? !SDL_memcmp(frame->hash, hash, 32) : frame->base)) return frame;
  }
#else
  (void)window;
  (void)hash;
#endif
  return NULL;
}

static bool home_upload(SDL_Texture *texture, const HomeFrame *frame, const HomeFrame *previous) {
#ifdef SHIA_COMPILED_HOME
  const Uint32 *rows = home_rows + frame->first_row;
  int first = 0, end = frame->height;
  if (previous && previous->width == frame->width && previous->height == frame->height) {
    const Uint32 *old = home_rows + previous->first_row;
    while (first < end && rows[first] == old[first]) ++first;
    while (end > first && rows[end - 1] == old[end - 1]) --end;
    if (first == end) return true;
  }
  SDL_Rect area = { 0, first, frame->width, end - first };
  void *pixels;
  int pitch;
  if (!SDL_LockTexture(texture, &area, &pixels, &pitch)) return false;
  bool ok = pitch >= frame->width * 4 && pitch % 4 == 0;
  for (int y = first; ok && y < end; ++y) {
    Uint32 *row = (Uint32 *)((Uint8 *)pixels + (size_t)(y - first) * pitch);
    size_t at = rows[y];
    for (int x = 0; x < frame->width;) {
      if (at >= SDL_arraysize(home_ops)) { ok = false; break; }
      const Uint32 op = home_ops[at++];
      const int count = (int)(op >> 1);
      const size_t length = (op & 1) ? 1 : (size_t)count;
      if (!count || count > frame->width - x || length > SDL_arraysize(home_ops) - at) { ok = false; break; }
      if (op & 1) SDL_memset4(row + x, home_ops[at], count);
      else SDL_memcpy(row + x, home_ops + at, length * 4);
      at += length;
      x += count;
    }
  }
  SDL_UnlockTexture(texture);
  return ok;
#else
  (void)texture;
  (void)frame;
  (void)previous;
  return false;
#endif
}
