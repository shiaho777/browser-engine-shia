#include <stdlib.h>
#include <CommonCrypto/CommonDigest.h>
#include "scene.h"

static bool local_scene, verified, echo, adopted;
static Uint8 initial_bar[CC_SHA256_DIGEST_LENGTH];

static void mark_start(Desktop *desktop, const char *event, int bytes) {
  fprintf(stderr, "@desktop %s %llu %d\n", event,
    (unsigned long long)(SDL_GetTicksNS() - desktop->started), bytes);
}

static bool preload(Desktop *desktop) {
  int w, h;
  if (!desktop->renderer || !SDL_GetRenderOutputSize(desktop->renderer, &w, &h) ||
      w != HOME_W || h != HOME_H + TOOLBAR_HEIGHT) return false;
  SDL_Texture *texture = SDL_CreateTexture(desktop->renderer, SDL_PIXELFORMAT_RGBA32,
    SDL_TEXTUREACCESS_STREAMING, HOME_W, HOME_H);
  if (!texture) return false;
  void *pixels = NULL;
  int pitch;
  if (!SDL_SetTextureBlendMode(texture, SDL_BLENDMODE_NONE) ||
      !SDL_LockTexture(texture, NULL, &pixels, &pitch)) {
    SDL_DestroyTexture(texture);
    return false;
  }
  bool ok = pitch >= HOME_W * 4 && pitch % 4 == 0;
  for (unsigned y = 0; ok && y < HOME_H; y++) {
    Uint32 *row = (Uint32 *)((Uint8 *)pixels + (size_t)y * pitch);
    size_t offset = offsets[y];
    unsigned x = 0;
    while (x < HOME_W) {
      if (offset >= SDL_arraysize(ops)) { ok = false; break; }
      const Uint32 command = ops[offset++];
      const unsigned count = command >> 1;
      const bool solid = command & 1;
      if (!count || count > HOME_W - x || (solid ? 1 : count) > SDL_arraysize(ops) - offset) {
        ok = false;
        break;
      }
      if (solid) SDL_memset4(row + x, ops[offset++], count);
      else {
        SDL_memcpy(row + x, ops + offset, count * 4);
        offset += count;
      }
      x += count;
    }
  }
  SDL_UnlockTexture(texture);
  if (!ok) { SDL_DestroyTexture(texture); return false; }
  desktop->surface = texture;
  desktop->surface_width = HOME_W;
  desktop->surface_height = HOME_H;
  mark_start(desktop, "decoded", sizeof offsets + sizeof ops);
  return true;
}

static bool region_hash(SDL_Renderer *renderer, SDL_Rect bounds, Uint8 *out) {
  SDL_Surface *raw = SDL_RenderReadPixels(renderer, &bounds);
  if (!raw) return false;
  SDL_Surface *rgba = SDL_ConvertSurface(raw, SDL_PIXELFORMAT_RGBA32);
  SDL_DestroySurface(raw);
  if (!rgba) return false;
  const bool exact = rgba->w == bounds.w && rgba->h == bounds.h && rgba->pitch == 4 * bounds.w;
  if (exact) CC_SHA256(rgba->pixels, (CC_LONG)(rgba->pitch * rgba->h), out);
  SDL_DestroySurface(rgba);
  return exact;
}

static void check_draw(Desktop *desktop) {
  Uint8 hash[CC_SHA256_DIGEST_LENGTH];
  const SDL_Rect field = { ADDRESS_LEFT, 0, HOME_W - ADDRESS_LEFT - 100, TOOLBAR_HEIGHT };
  if (!desktop->initial_drawn && !region_hash(desktop->renderer, field, initial_bar)) exit(71);
  if (!echo && desktop->editing_address && !SDL_strcmp(desktop->draft.text, "shia-test")) {
    if (!region_hash(desktop->renderer, field, hash) || !SDL_memcmp(hash, initial_bar, sizeof hash)) exit(72);
    echo = true;
  }
  if (desktop->surface && (!verified || (desktop->surface_token && !adopted))) {
    const SDL_Rect page = { 0, TOOLBAR_HEIGHT, HOME_W, HOME_H };
    if (!region_hash(desktop->renderer, page, hash) || SDL_memcmp(hash, home_hash, sizeof hash)) exit(73);
    verified = true;
    if (desktop->surface_token) {
      if (!desktop->editing_address || SDL_strcmp(desktop->draft.text, "shia-test")) exit(74);
      adopted = true;
    }
  }
}

static void after_draw(Desktop *desktop) {
  static bool first, home, typed, accepted;
  if (!first) {
    first = true;
    mark_start(desktop, "toolbar", 0);
  }
  if (verified && !home) {
    home = true;
    mark_start(desktop, "home", 0);
  }
  if (echo && !typed) {
    typed = true;
    mark_start(desktop, "echo", 0);
  }
  if (adopted && !accepted) {
    accepted = true;
    mark_start(desktop, "adopted", 0);
  }
}

static void probe_input(Desktop *desktop) {
  mark_start(desktop, "ready", 0);
  SDL_Event event = { .type = SDL_EVENT_TEXT_INPUT };
  event.text.text = "shia-test";
  event.text.windowID = SDL_GetWindowID(desktop->window);
  if (!SDL_PushEvent(&event)) exit(75);
}
