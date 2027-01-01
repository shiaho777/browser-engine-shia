#include "scene-store.h"
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <sys/mman.h>
#include <unistd.h>

static void check(bool condition, const char *step) {
  if (condition) return;
  fprintf(stderr, "%s failed: %s\n", step, SDL_GetError());
  exit(1);
}

static void compare(SceneStore *store, const Uint8 *expected) {
  size_t pitch;
  Uint8 *base = scene_lock(store, &pitch);
  check(base != NULL, "lock");
  size_t line = store->width * 4;
  for (int y = 0; y < store->height; y++)
    check(!SDL_memcmp(base + y * pitch, expected + y * line, line), "rows");
  scene_unlock(store);
}

int main(void) {
  const int w = 960, h = 682;
  const size_t offset = 65536, bytes = w * h * 4;
  char name[32];
  snprintf(name, sizeof name, "/shia-%08x%08x", arc4random(), arc4random());
  int fd = shm_open(name, O_CREAT | O_EXCL | O_RDWR, 0600);
  check(fd >= 0 && !shm_unlink(name) && !ftruncate(fd, offset + (4 << 20)), "exchange");
  Uint8 *data = mmap(NULL, bytes, PROT_READ | PROT_WRITE, MAP_SHARED, fd, offset);
  check(data != MAP_FAILED, "mapping");
  for (size_t i = 0; i < bytes; i++) data[i] = (Uint8)(i * 13 + i / 37);
  SceneStore *store = SDL_calloc(1, sizeof *store);
  check(store != NULL, "store");
  store->width = w;
  store->height = h;
  store->format = SDL_PIXELFORMAT_RGBA32;
  store->metal = shia_import_frame(fd, offset, w, h);
  close(fd);
  check(store->metal != NULL, "Metal import");
  compare(store, data);
  check(SDL_Init(SDL_INIT_VIDEO), "SDL");
  SDL_Window *window = SDL_CreateWindow("Shia", w, h, SDL_WINDOW_HIDDEN | SDL_WINDOW_METAL);
  check(window != NULL, "hidden window");
  SDL_Renderer *metal = SDL_CreateRenderer(window, "metal");
  check(metal != NULL, "Metal renderer");
  SDL_Surface *canvas = SDL_CreateSurface(w, h, SDL_PIXELFORMAT_RGBA32);
  SDL_Renderer *cpu = SDL_CreateSoftwareRenderer(canvas);
  check(cpu != NULL, "software renderer");
  IOSurfaceRef surface = CVPixelBufferGetIOSurface(store->metal);
  for (int i = 0; i < 2; i++) {
    SDL_Texture *view = NULL;
    check(scene_attach(store, metal, &view) && view && !store->cpu, "Metal attach");
    check(SDL_RenderTexture(metal, view, NULL, NULL), "render");
    SDL_Surface *frame = SDL_RenderReadPixels(metal, NULL);
    check(frame != NULL, "readback");
    SDL_Surface *rgba = SDL_ConvertSurface(frame, SDL_PIXELFORMAT_RGBA32);
    check(rgba && rgba->w == w && rgba->h == h, "convert");
    for (int y = 0; y < h; y++) {
      const Uint8 *line = (Uint8 *)rgba->pixels + y * rgba->pitch;
      for (int x = 0; x < w; x++)
        check(!SDL_memcmp(line + x * 4, data + (y * w + x) * 4, 3), "RGB channels");
    }
    SDL_DestroySurface(rgba);
    SDL_DestroySurface(frame);
    SDL_DestroyTexture(view);
    view = NULL;
    check(scene_attach(store, cpu, &view) && !view && store->cpu, "software attach");
    check(surface == CVPixelBufferGetIOSurface(store->metal) &&
      store->cpu->pixels == CVPixelBufferGetBaseAddress(store->metal), "shared backing");
    const SDL_Rect rect = { 7, 19, 9, 1 };
    const size_t start = (rect.y * w + rect.x) * 4;
    SDL_memset(data + start, 37 + i, rect.w * 4);
    check(scene_write(store, data, &rect, &start, 1), "patch");
    compare(store, data);
  }
  scene_drop(store);
  munmap(data, bytes);
  SDL_DestroyRenderer(cpu);
  SDL_DestroySurface(canvas);
  SDL_DestroyRenderer(metal);
  SDL_DestroyWindow(window);
  SDL_Quit();
  puts("Metal import, RGB readback and two software transitions passed");
  return 0;
}
