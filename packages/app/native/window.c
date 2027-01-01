#ifndef _GNU_SOURCE
#define _GNU_SOURCE
#endif
#include <SDL3/SDL.h>
#include <SDL3/SDL_main.h>

#include "audio.h"
#include "scene-store.h"
#include "address.h"
#include "home.h"
#include "standby-window.h"

#include <errno.h>
#include <math.h>
#include <poll.h>
#include <sys/mman.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <unistd.h>

enum { TOOLBAR_HEIGHT = 38, ADDRESS_LEFT = 100 };
enum {
  PACKET_SURFACE = 1, PACKET_LOCATION = 2, PACKET_ERROR = 3, PACKET_INPUT_AREA = 4,
  PACKET_VIDEO_SCENE = 9, PACKET_VIDEO_FRAME = 10, PACKET_JOURNEY_CLICK = 11, PACKET_JOURNEY_CAPTURE = 12,
  PACKET_JOURNEY_KEY = 13, PACKET_VIDEO_SCENE_PATCH = 14,
  PACKET_CURSOR = 15, PACKET_JOURNEY_POINTER = 16, PACKET_JOURNEY_BUTTON = 17,
  PACKET_CLIPBOARD = 18, PACKET_JOURNEY_CLIPBOARD = 19, PACKET_JOURNEY_VISIBILITY = 20, PACKET_JOURNEY_TOUCH = 21, PACKET_BOOKMARK = 22, PACKET_SURFACE_PATCH = 23, PACKET_JOURNEY_RESET = 24, PACKET_RECOVER = 25, PACKET_JOURNEY_RESIZE = 26, PACKET_HOME = 27,
  PACKET_RETAIN = 28, PACKET_RECALL = 29, PACKET_SCROLL = 30, PACKET_MAPPED = 31,
  PATCH_STRIDE = 1 << 20, PATCH_SLOTS = 4, PATCH_OFFSET = 64, FULL_SLOT_SIZE = 16 << 20,
  CLIPBOARD_LIMIT = 8 << 20,
  SCENE_HEADER = 28, SCENE_PATCH_HEADER = 24, SCENE_PATCH_RECT = 16, SCENE_PATCH_LIMIT = 8,
  FRAME_HEADER = 4, JOURNEY_OUTPUT = 4
};

enum { TOUCH_DOWN, TOUCH_MOVE, TOUCH_UP, TOUCH_CANCEL };
enum { TOUCH_CONTACT_LIMIT = 16 };
static const char *touch_phases[] = {"down", "move", "up", "cancel"};

#ifdef __APPLE__
#include <mach/mach_time.h>

SDL_Texture *shia_address_texture(SDL_Renderer *renderer, const char *text);
void shia_activate_window(SDL_Window *window);
void shia_configure_floating_journey_window(SDL_Window *window);
void *shia_observe_mouse_button(SDL_Window *window, Uint32 event_type);
void shia_stop_observing_mouse(void *monitor);
#endif

typedef struct {
  Uint32 kind;
  Uint32 width;
  Uint32 height;
  Uint32 token;
  Uint32 length;
  Uint8 *bytes;
  Uint8 *mapping;
#ifdef __APPLE__
  CVPixelBufferRef imported;
#endif
  Uint64 read_at;
  Uint64 received_at;
} Packet;

typedef struct {
  Uint32 event;
  SDL_AtomicInt stopping;
  bool trace_video;
  bool journey;
} Receiver;

typedef struct {
  Uint32 pointer_id;
  SDL_TouchID device;
  SDL_FingerID finger;
  bool on_page;
  bool toolbar_tap;
  float start_x;
  float start_y;
} TouchContact;

enum { SCENE_BUDGET = 32 << 20, BLOCK_PIXELS = 512 };

typedef struct {
  Uint8 *pixels;
  Uint32 color;
  Uint16 size;
} SceneBlock;

typedef struct {
  SDL_Window *window;
  SDL_Renderer *renderer;
  SceneBlock *blocks;
  size_t block_count, block_bytes;
  Uint64 last_recovery;
  Uint64 retry_acceleration;
  Uint64 retry_display;
  Uint64 retry_present;
  bool awaiting_resume;
  Uint32 display_delay;
  Uint32 retry_interval;
  char preferred_renderer[64];
  unsigned recoveries;
  unsigned consecutive_failures;
  bool interrupt_upload;
  Uint32 last_frame;
  Uint32 saved_surface_offset;
  SDL_Texture *surface;
  SDL_Texture *spare;
  SceneStore *store, *spare_store;
  Uint32 spare_token, retain_token;
  int spare_width, spare_height;
  int surface_row, spare_row;
  const HomeFrame *home;
  bool pending_motion;
  float motion_x, motion_y;
  SDL_Texture *video;
  Uint8 *saved_surface;
  Uint8 *saved_video;
  Uint32 saved_video_offset;
  Uint32 restored_token;
  bool trace_start;
  bool initial_drawn;
  bool content_drawn;
  Uint64 started;
  Address preedit;
  int saved_width, saved_height, saved_pixels_width, saved_pixels_height;
  int surface_width;
  int surface_height;
  int video_width;
  int video_height;
  SDL_FRect video_rect;
  Uint32 surface_token;
  Uint32 presented;
  Uint32 video_token;
  Uint32 video_presented;
  Uint64 surface_presented_at, video_presented_at;
  Uint64 video_read_at;
  Uint64 video_received_at;
  Uint64 video_handled_at;
#ifdef __APPLE__
  Uint64 clock_sample_at;
  SDL_Texture *address_texture;
  char last_line[ADDRESS_LIMIT + 1];
#endif
  char address[ADDRESS_LIMIT + 1];
  Address draft;
  bool bookmarked;
  Uint32 mark_index;
  Uint32 mark_count;
  SDL_Rect page_input;
  char error[512];
  bool editing_address;
  unsigned page_keys;
  bool page_composing;
  bool composition_clear_pending;
  bool pointer_over_page;
  Uint8 page_button;
  TouchContact touches[TOUCH_CONTACT_LIMIT];
  unsigned touch_count;
  bool checked_visibility;
  SDL_WindowFlags draw_blockers;
  char *journey_clipboard;
  SDL_Cursor *cursors[3];
} Desktop;

#ifdef __APPLE__
static SDL_AtomicInt metal_frame_size;
#endif

static void release_packet(Packet *packet) {
  if (packet != NULL) {
#ifdef __APPLE__
    if (packet->imported) CVPixelBufferRelease(packet->imported);
#endif
    if (packet->mapping) {
      munmap(packet->mapping, packet->length + (packet->kind == PACKET_SURFACE ? 0 : PATCH_OFFSET));
      printf("patch-read %u\n", packet->token);
    }
    SDL_free(packet->bytes);
    SDL_free(packet);
  }
}

static bool receive_bytes(Receiver *receiver, int fd, void *destination, size_t length) {
  Uint8 *bytes = destination;
  while (length > 0 && !SDL_GetAtomicInt(&receiver->stopping)) {
    struct pollfd input = { .fd = fd, .events = POLLIN };
    const int ready = poll(&input, 1, 100);
    if (ready < 0 && errno == EINTR) continue;
    if (ready < 0) return false;
    if (ready == 0) continue;
    const ssize_t count = read(input.fd, bytes, length);
    if (count < 0 && errno == EINTR) continue;
    if (count <= 0) return false;
    bytes += count;
    length -= (size_t)count;
  }
  return length == 0;
}

static bool receive_header(Receiver *receiver, int fd, Packet *packet) {
  Uint32 header[5];
  if (!receive_bytes(receiver, fd, header, sizeof header)) return false;
  *packet = (Packet){ .kind = SDL_Swap32LE(header[0]), .width = SDL_Swap32LE(header[1]), .height = SDL_Swap32LE(header[2]),
    .token = SDL_Swap32LE(header[3]), .length = SDL_Swap32LE(header[4]) };
  return true;
}

static int receive_audio(void *argument) {
  Receiver *receiver = argument;
  ShiaAudio *audio = shia_audio_create();
  if (audio == NULL) return 1;
  Packet packet;
  while (receive_header(receiver, 3, &packet) && shia_audio_packet_valid(packet.kind, packet.length)) {
    if (packet.length > 0) {
      packet.bytes = SDL_malloc(packet.length);
      if (packet.bytes == NULL) break;
    }
    const bool read = receive_bytes(receiver, 3, packet.bytes, packet.length);
    if (read) shia_audio_receive(audio, packet.kind, packet.token, packet.width, packet.height, packet.bytes, packet.length);
    SDL_free(packet.bytes);
    if (!read) break;
  }
  shia_audio_destroy(audio);
  return 0;
}

static Uint64 image_size(Uint32 width, Uint32 height) {
  return width == 0 || height == 0 || width > 12288 || height > 12288 ? 0 : (Uint64)width * height * 4;
}

static Uint32 read_u32(const Uint8 *bytes);

static bool map_patch(Packet *packet) {
  char marker = 0;
  struct iovec data = { &marker, 1 };
  union { struct cmsghdr header; char bytes[CMSG_SPACE(sizeof(int))]; } control;
  struct msghdr message = { .msg_iov = &data, .msg_iovlen = 1, .msg_control = control.bytes, .msg_controllen = sizeof control.bytes };
  ssize_t received;
  do { received = recvmsg(STDOUT_FILENO, &message, MSG_DONTWAIT); } while (received < 0 && errno == EINTR);
  if (received != 1) return false;
  struct cmsghdr *header = CMSG_FIRSTHDR(&message);
  if (!header || header->cmsg_level != SOL_SOCKET || header->cmsg_type != SCM_RIGHTS || header->cmsg_len != CMSG_LEN(sizeof(int))) return false;
  int fd;
  SDL_memcpy(&fd, CMSG_DATA(header), sizeof fd);
  const Uint32 slot = read_u32(packet->bytes), length = read_u32(packet->bytes + 4);
  const Uint32 count = packet->length >= 16 ? read_u32(packet->bytes + 12) : 0;
  struct stat info;
  void *mapping = MAP_FAILED;
  const bool full = slot == PATCH_SLOTS && packet->length == 8 && length >= 32768 && length <= FULL_SLOT_SIZE &&
    length == image_size(packet->width, packet->height);
  if (marker == 'P' && !(message.msg_flags & MSG_CTRUNC) && fstat(fd, &info) == 0 &&
      info.st_size >= PATCH_SLOTS * PATCH_STRIDE + FULL_SLOT_SIZE) {
    if (full) mapping = mmap(NULL, length, PROT_READ, MAP_SHARED, fd, info.st_size - FULL_SLOT_SIZE);
    else if (slot <= PATCH_SLOTS &&
      count && count <= SCENE_PATCH_LIMIT && packet->length == 8 + SCENE_PATCH_HEADER + count * SCENE_PATCH_RECT &&
      length >= 1024 && length <= (slot == PATCH_SLOTS ? FULL_SLOT_SIZE : PATCH_STRIDE) - PATCH_OFFSET &&
      length < image_size(packet->width, packet->height)) {
      const off_t offset = info.st_size - FULL_SLOT_SIZE - (PATCH_SLOTS - slot) * PATCH_STRIDE;
      mapping = mmap(NULL, PATCH_OFFSET + length, PROT_READ, MAP_SHARED, fd, offset);
    }
  }
#ifdef __APPLE__
  if (mapping != MAP_FAILED && full) {
    const int size = SDL_GetAtomicInt(&metal_frame_size);
    if (size && size != (int)((packet->width << 16) | packet->height))
      packet->imported = shia_import_frame(fd, info.st_size - FULL_SLOT_SIZE, packet->width, packet->height);
  }
#endif
  close(fd);
  if (mapping == MAP_FAILED) return false;
  packet->mapping = mapping;
  if (full) {
    packet->kind = PACKET_SURFACE;
    packet->length = length;
    return true;
  }
  SDL_memmove(packet->bytes, packet->bytes + 8, packet->length - 8);
  packet->kind = read_u32(packet->bytes + 20) == 0x7fc05348u ? PACKET_SCROLL : PACKET_SURFACE_PATCH;
  packet->length = length;
  return true;
}

static int receive_packets(void *argument) {
  Receiver *receiver = argument;
  Packet command;
  while (receive_header(receiver, STDIN_FILENO, &command)) {
    const Uint32 kind = command.kind;
    const Uint32 width = command.width;
    const Uint32 height = command.height;
    const Uint32 length = command.length;
    if (kind == PACKET_SURFACE || kind == PACKET_VIDEO_FRAME || kind == PACKET_VIDEO_SCENE || kind == PACKET_VIDEO_SCENE_PATCH || kind == PACKET_SCROLL || kind == PACKET_SURFACE_PATCH) {
      const Uint64 size = image_size(width, height);
      if (size == 0) break;
      if ((kind == PACKET_SURFACE && length != size) || (kind == PACKET_VIDEO_FRAME && length != size + FRAME_HEADER)
          || (kind == PACKET_VIDEO_SCENE && (length < size + SCENE_HEADER || length > size + SCENE_HEADER + (24 << 20)))
          || ((kind == PACKET_VIDEO_SCENE_PATCH || kind == PACKET_SCROLL || kind == PACKET_SURFACE_PATCH) && (length < SCENE_PATCH_HEADER + SCENE_PATCH_RECT + 4 || length >= size))) break;
    } else if (kind == PACKET_MAPPED) {
      if (!command.token || !image_size(width, height) || (length != 8 && length < 8 + SCENE_PATCH_HEADER + SCENE_PATCH_RECT) ||
          length > 8 + SCENE_PATCH_HEADER + SCENE_PATCH_LIMIT * SCENE_PATCH_RECT) break;
    } else if (kind == PACKET_RETAIN) {
      if (length || width || height) break;
    } else if (kind == PACKET_RECALL) {
      if (length != 4 || !command.token || !image_size(width, height)) break;
    } else if (kind == PACKET_HOME) {
      if (length != 32 || !command.token || (width != 960 && width != 1920) || height != 682 * (width / 960)) break;
    } else if (kind == PACKET_BOOKMARK) {
      if (length > ADDRESS_LIMIT || width == 0 || width > height) break;
    } else if (kind == PACKET_INPUT_AREA) {
      if (length != 4 * sizeof(Uint32)) break;
    } else if (receiver->journey && (kind == PACKET_JOURNEY_CLICK || kind == PACKET_JOURNEY_CAPTURE)) {
      if (length != (kind == PACKET_JOURNEY_CLICK ? 8u : 0u)) break;
    } else if (receiver->journey && kind == PACKET_JOURNEY_KEY) {
      if (length != 1u || width > 15u) break;
    } else if (kind == PACKET_RECOVER) {
      if (length || width || height) break;
    } else if (receiver->journey && kind == PACKET_JOURNEY_RESIZE) {
      if (length || width < 320 || height < 240 || width > 4096 || height > 4096) break;
    } else if (receiver->journey && kind == PACKET_JOURNEY_RESET) {
      if (length != 0 || width > 3u || height != 0) break;
    } else if (receiver->journey && kind == PACKET_JOURNEY_VISIBILITY) {
      if (length != 0 || width > 1u) break;
    } else if (receiver->journey && kind == PACKET_JOURNEY_TOUCH) {
      if (length != 12u || width >= SDL_arraysize(touch_phases) || height > 0x7fffffffu || (height != 0 && height < 3u)) break;
    } else if (kind == PACKET_CURSOR) {
      if (length != 1u) break;
    } else if (receiver->journey && (kind == PACKET_JOURNEY_POINTER || kind == PACKET_JOURNEY_BUTTON)) {
      if (length != 9u || width > (kind == PACKET_JOURNEY_BUTTON ? 2u : 0u)) break;
    } else if (kind == PACKET_CLIPBOARD || (receiver->journey && kind == PACKET_JOURNEY_CLIPBOARD)) {
      if (length > CLIPBOARD_LIMIT) break;
    } else if ((kind != PACKET_LOCATION && kind != PACKET_ERROR) || length > ADDRESS_LIMIT * 2 + 1) {
      break;
    }
    Packet *packet = SDL_malloc(sizeof *packet);
    if (packet == NULL) break;
    *packet = command;
    const bool trace_video = receiver->trace_video && (kind == PACKET_VIDEO_FRAME || kind == PACKET_VIDEO_SCENE);
    if (trace_video) packet->read_at = SDL_GetTicksNS();
    packet->bytes = SDL_malloc((size_t)length + 1);
    if (packet->bytes == NULL || !receive_bytes(receiver, STDIN_FILENO, packet->bytes, length)) {
      release_packet(packet);
      break;
    }
    packet->bytes[length] = 0;
    if (kind == PACKET_MAPPED && !map_patch(packet)) {
      printf("patch-miss %u\n", packet->token);
      release_packet(packet);
      continue;
    }
    if (trace_video) packet->received_at = SDL_GetTicksNS();
    SDL_Event event = { .type = receiver->event };
    event.user.data1 = packet;
    if (!SDL_PushEvent(&event)) {
      release_packet(packet);
      break;
    }
  }
  if (!SDL_GetAtomicInt(&receiver->stopping)) {
    SDL_Event event = { .type = receiver->event };
    SDL_PushEvent(&event);
  }
  return 0;
}

static void send_text(const char *verb, const char *text) {
  flockfile(stdout);
  printf("%s", verb);
  for (const unsigned char *byte = (const unsigned char *)text; *byte != 0; byte++) {
    printf("%02x", (unsigned int)*byte);
  }
  putchar('\n');
  funlockfile(stdout);
}

static void send_viewport(SDL_Window *window) {
  int width, height, pixels_width, pixels_height;
  if (SDL_GetWindowSize(window, &width, &height)
      && SDL_GetWindowSizeInPixels(window, &pixels_width, &pixels_height)
      && width > 0 && height > TOOLBAR_HEIGHT && pixels_width > 0 && pixels_height > 0) {
    printf("viewport %d %d %.6f\n", width, height - TOOLBAR_HEIGHT, (double)pixels_width / width);
  }
}

static bool put_texture(SDL_Renderer *renderer, SDL_Texture **texture, int *current_width, int *current_height,
    int width, int height, const Uint8 *pixels) {
  if (*texture == NULL || width != *current_width || height != *current_height) {
    SDL_DestroyTexture(*texture);
    *texture = SDL_CreateTexture(renderer, SDL_PIXELFORMAT_RGBA32, SDL_TEXTUREACCESS_STREAMING, width, height);
    if (*texture == NULL) return false;
    *current_width = width;
    *current_height = height;
  }
  return SDL_UpdateTexture(*texture, NULL, pixels, width * 4);
}

static void release_scene(Desktop *desktop);

static bool put_stored_base(Desktop *desktop, const Packet *packet) {
  const int width = packet->width, height = packet->height;
  const bool reuse = desktop->store && desktop->store->width == width && desktop->store->height == height;
  SDL_Texture *view = NULL;
  SceneStore *store = reuse ? desktop->store : NULL;
  bool imported = false;
#ifdef __APPLE__
  if (!reuse && packet->imported) {
    store = SDL_calloc(1, sizeof *store);
    if (store) {
      store->width = width;
      store->height = height;
      store->format = SDL_PIXELFORMAT_RGBA32;
      store->metal = CVPixelBufferRetain(packet->imported);
      imported = scene_attach(store, desktop->renderer, &view);
      if (!imported) {
        scene_drop(store);
        store = NULL;
      }
    }
  }
#endif
  if (!store) store = scene_create(desktop->renderer, width, height, &view);
  if (!store) return false;
  const SDL_Rect area = { 0, 0, width, height };
  const size_t offset = 0;
  if (!imported && !scene_write(store, packet->mapping, &area, &offset, 1)) {
    if (!reuse) {
      SDL_DestroyTexture(view);
      scene_drop(store);
    }
    return false;
  }
  if (!reuse) {
    SDL_DestroyTexture(desktop->surface);
    release_scene(desktop);
    desktop->surface = view;
    desktop->store = store;
  }
#ifdef __APPLE__
  SDL_SetAtomicInt(&metal_frame_size, store->metal && !store->cpu ? (width << 16) | height : 0);
  if (imported && desktop->trace_start) printf("window-metal-import %u %u\n", packet->token, packet->length);
#endif
  desktop->surface_width = width;
  desktop->surface_height = height;
  desktop->surface_row = 0;
  desktop->surface_token = packet->token;
  return true;
}

static bool put_base(Desktop *desktop, const Packet *packet, const Uint8 *pixels, SDL_BlendMode blend) {
  if (packet->kind == PACKET_SURFACE && packet->mapping && put_stored_base(desktop, packet)) return true;
  if (desktop->store) {
    SDL_DestroyTexture(desktop->surface);
    desktop->surface = NULL;
  }
  if (!put_texture(desktop->renderer, &desktop->surface, &desktop->surface_width, &desktop->surface_height,
        (int)packet->width, (int)packet->height, pixels) || !SDL_SetTextureBlendMode(desktop->surface, blend)) return false;
  if (packet->mapping && desktop->store) {
    scene_drop(desktop->store);
    desktop->store = NULL;
  }
  desktop->surface_row = 0;
  desktop->surface_token = packet->token;
  return true;
}

static Uint32 read_u32(const Uint8 *bytes) {
  Uint32 bits;
  SDL_memcpy(&bits, bytes, sizeof bits);
  return SDL_Swap32LE(bits);
}

static float read_float(const Uint8 *bytes) {
  const Uint32 bits = read_u32(bytes);
  float value;
  SDL_memcpy(&value, &bits, sizeof value);
  return value;
}

static bool read_video_rect(const Uint8 *bytes, SDL_FRect *rect) {
  *rect = (SDL_FRect){ read_float(bytes), read_float(bytes + 4), read_float(bytes + 8), read_float(bytes + 12) };
  return isfinite(rect->x) && isfinite(rect->y) && isfinite(rect->w) && isfinite(rect->h) && rect->w > 0 && rect->h > 0;
}

static bool put_video(Desktop *desktop, Uint32 width, Uint32 height, Uint32 token, const Uint8 *pixels) {
  if (!put_texture(desktop->renderer, &desktop->video, &desktop->video_width, &desktop->video_height,
        (int)width, (int)height, pixels) || !SDL_SetTextureScaleMode(desktop->video, SDL_SCALEMODE_NEAREST)) return false;
  desktop->video_token = token;
  return true;
}

static void release_blocks(Desktop *desktop) {
  for (size_t i = 0; i < desktop->block_count; ++i) SDL_free(desktop->blocks[i].pixels);
  SDL_free(desktop->blocks);
  desktop->blocks = NULL;
  desktop->block_count = desktop->block_bytes = 0;
}

static void read_block(const SceneBlock *block, Uint8 *out, size_t start, size_t count) {
  if (!block->size) {
    SDL_memset4(out, block->color, count);
  } else if (block->size == BLOCK_PIXELS * 4) {
    SDL_memcpy(out, block->pixels + start * 4, count * 4);
  } else if (block->size == BLOCK_PIXELS * 3) {
    const Uint8 *rgb = block->pixels + start * 3;
    for (size_t i = 0; i < count; ++i) {
      SDL_memcpy(out + i * 4, rgb + i * 3, 3);
      out[i * 4 + 3] = 255;
    }
  } else {
    const Uint8 *runs = block->pixels;
    while (count) {
      const size_t length = (size_t)*runs + 1;
      if (length > start) {
        const size_t n = SDL_min(count, length - start);
        Uint32 color;
        SDL_memcpy(&color, runs + 1, 4);
        SDL_memset4(out, color, n);
        out += n * 4;
        count -= n;
        start = 0;
      } else start -= length;
      runs += 5;
    }
  }
}

static bool store_block(Desktop *desktop, SceneBlock *block, const Uint8 *bytes, size_t video) {
  Uint32 first;
  SDL_memcpy(&first, bytes, 4);
  size_t i = 1;
  for (; i < BLOCK_PIXELS; ++i) {
    Uint32 color;
    SDL_memcpy(&color, bytes + i * 4, 4);
    if (color != first) break;
  }
  if (i == BLOCK_PIXELS) {
    desktop->block_bytes -= block->size;
    SDL_free(block->pixels);
    *block = (SceneBlock){ .color = first };
    return true;
  }
  Uint8 encoded[BLOCK_PIXELS * 3];
  size_t size = 0;
  for (i = 0; i < BLOCK_PIXELS && size + 5 <= sizeof encoded;) {
    const size_t begin = i++;
    while (i < BLOCK_PIXELS && i - begin < 256 && !SDL_memcmp(bytes + begin * 4, bytes + i * 4, 4)) ++i;
    encoded[size] = (Uint8)(i - begin - 1);
    SDL_memcpy(encoded + size + 1, bytes + begin * 4, 4);
    size += 5;
  }
  if (i < BLOCK_PIXELS) {
    for (i = 0; i < BLOCK_PIXELS && bytes[i * 4 + 3] == 255; ++i)
      SDL_memcpy(encoded + i * 3, bytes + i * 4, 3);
    size = i == BLOCK_PIXELS ? sizeof encoded : BLOCK_PIXELS * 4;
  }
  const size_t total = desktop->block_bytes - block->size + size;
  if (total + video > SCENE_BUDGET) return false;
  if (block->size != size) {
    Uint8 *pixels = SDL_realloc(block->pixels, size);
    if (!pixels) return false;
    block->pixels = pixels;
    block->size = (Uint16)size;
    desktop->block_bytes = total;
  }
  SDL_memcpy(block->pixels, size == BLOCK_PIXELS * 4 ? bytes : encoded, size);
  return true;
}

static bool save_blocks(Desktop *desktop, size_t offset, const Uint8 *bytes, size_t length, size_t video) {
  while (length) {
    SceneBlock *block = &desktop->blocks[offset / BLOCK_PIXELS];
    const size_t start = offset % BLOCK_PIXELS;
    const size_t count = SDL_min(length, BLOCK_PIXELS - start);
    Uint32 patch[BLOCK_PIXELS];
    const Uint8 *whole = bytes;
    if (count != BLOCK_PIXELS) {
      read_block(block, (Uint8 *)patch, 0, BLOCK_PIXELS);
      SDL_memcpy(patch + start, bytes, count * 4);
      whole = (Uint8 *)patch;
    }
    if (!store_block(desktop, block, whole, video)) return false;
    offset += count;
    length -= count;
    bytes += count * 4;
  }
  return true;
}

static bool compact_surface(Desktop *desktop, const Uint8 *pixels, size_t size, size_t video) {
  const size_t count = (size / 4 + BLOCK_PIXELS - 1) / BLOCK_PIXELS;
  if (count * sizeof(SceneBlock) + video > SCENE_BUDGET) return false;
  release_blocks(desktop);
  desktop->blocks = SDL_calloc(count, sizeof(SceneBlock));
  if (!desktop->blocks) return false;
  desktop->block_count = count;
  desktop->block_bytes = count * sizeof(SceneBlock);
  return save_blocks(desktop, 0, pixels, size / 4, video);
}

static bool restore_blocks(Desktop *desktop) {
  desktop->surface = SDL_CreateTexture(desktop->renderer, SDL_PIXELFORMAT_RGBA32, SDL_TEXTUREACCESS_STREAMING,
    desktop->surface_width, desktop->surface_height);
  void *pixels;
  int pitch;
  if (!desktop->surface || !SDL_LockTexture(desktop->surface, NULL, &pixels, &pitch)) return false;
  size_t offset = 0;
  for (int y = 0; y < desktop->surface_height; ++y) {
    Uint8 *line = (Uint8 *)pixels + (size_t)y * pitch;
    for (int x = 0; x < desktop->surface_width;) {
      SceneBlock *block = &desktop->blocks[offset / BLOCK_PIXELS];
      const int start = (int)(offset % BLOCK_PIXELS);
      const int count = SDL_min(desktop->surface_width - x, BLOCK_PIXELS - start);
      read_block(block, line + x * 4, (size_t)start, (size_t)count);
      offset += count;
      x += count;
    }
  }
  SDL_UnlockTexture(desktop->surface);
  return true;
}

static void release_scene(Desktop *desktop) {
  scene_drop(desktop->store);
  desktop->store = NULL;
  desktop->home = NULL;
  release_blocks(desktop);
  if (desktop->saved_video != desktop->saved_surface) SDL_free(desktop->saved_video);
  SDL_free(desktop->saved_surface);
  desktop->saved_surface = desktop->saved_video = NULL;
  desktop->saved_surface_offset = desktop->saved_video_offset = 0;
  desktop->restored_token = 0;
}

static bool display_home(Desktop *desktop, const HomeFrame *frame, Uint32 token) {
  if (!frame || !desktop->renderer) return false;
  const bool reuse = desktop->home && desktop->surface && desktop->home->width == frame->width;
  SDL_Texture *texture = reuse ? desktop->surface : SDL_CreateTexture(desktop->renderer,
    SDL_PIXELFORMAT_RGBA32, SDL_TEXTUREACCESS_STREAMING, frame->width, frame->height);
  if (!texture || !SDL_SetTextureBlendMode(texture, SDL_BLENDMODE_NONE) ||
      !home_upload(texture, frame, reuse ? desktop->home : NULL)) {
    if (!reuse) SDL_DestroyTexture(texture);
    return false;
  }
  if (!reuse) SDL_DestroyTexture(desktop->surface);
  SDL_DestroyTexture(desktop->video);
  desktop->video = NULL;
  desktop->video_token = desktop->video_presented = 0;
  release_scene(desktop);
  desktop->home = frame;
  desktop->surface_row = 0;
  desktop->surface = texture;
  desktop->surface_width = frame->width;
  desktop->surface_height = frame->height;
  desktop->surface_token = desktop->last_frame = token;
  desktop->saved_width = 960;
  desktop->saved_height = 720;
  desktop->saved_pixels_width = frame->width;
  desktop->saved_pixels_height = 720 * (frame->width / 960);
  return true;
}

static void save_scene(Desktop *desktop, Packet *packet) {
  desktop->home = NULL;
  const Uint64 bytes = image_size(desktop->surface_width, desktop->surface_height);
  const Uint64 video = desktop->video ? image_size(desktop->video_width, desktop->video_height) : 0;
  if (packet->kind == PACKET_SURFACE || packet->kind == PACKET_VIDEO_SCENE) {
    const bool stored = packet->mapping && desktop->store;
    if (!stored && desktop->store) {
      scene_drop(desktop->store);
      desktop->store = NULL;
    }
    if (!SDL_GetWindowSize(desktop->window, &desktop->saved_width, &desktop->saved_height) ||
        !SDL_GetWindowSizeInPixels(desktop->window, &desktop->saved_pixels_width, &desktop->saved_pixels_height)) {
      if (stored) desktop->saved_width = 0;
      else release_scene(desktop);
      return;
    }
    if (stored) return;
  }
  if (packet->kind == PACKET_SCROLL || packet->kind == PACKET_SURFACE_PATCH || packet->kind == PACKET_VIDEO_SCENE_PATCH) return;
  if (bytes + video > SCENE_BUDGET || (desktop->blocks && packet->kind == PACKET_VIDEO_FRAME)) {
    const bool frame = packet->kind == PACKET_VIDEO_FRAME;
    const bool combined = packet->kind == PACKET_VIDEO_SCENE;
    const bool reuse = combined && !read_u32(packet->bytes);
    const Uint8 *base = frame ? desktop->saved_surface : packet->bytes;
    const size_t base_offset = frame ? desktop->saved_surface_offset : combined ? SCENE_HEADER : 0;
    if ((reuse && !desktop->saved_video) || (frame && desktop->blocks ?
        desktop->block_bytes + video > SCENE_BUDGET : !base ||
        !compact_surface(desktop, base + base_offset, (size_t)bytes, (size_t)video))) {
      release_scene(desktop);
      return;
    }
    Uint8 *next = NULL;
    if (video && !frame) {
      next = SDL_malloc((size_t)video);
      if (!next) {
        release_scene(desktop);
        return;
      }
      SDL_memcpy(next, reuse ? desktop->saved_video + desktop->saved_video_offset :
          packet->bytes + SCENE_HEADER + bytes, (size_t)video);
    }
    if (desktop->saved_video != desktop->saved_surface) SDL_free(desktop->saved_video);
    SDL_free(desktop->saved_surface);
    desktop->saved_surface = NULL;
    desktop->saved_surface_offset = 0;
    desktop->saved_video = frame ? packet->bytes : next;
    desktop->saved_video_offset = frame ? FRAME_HEADER : 0;
    if (frame) packet->bytes = NULL;
    return;
  }
  if (packet->kind == PACKET_SURFACE) {
    release_scene(desktop);
    if (packet->mapping) {
      desktop->saved_surface = SDL_malloc(packet->length);
      if (desktop->saved_surface) SDL_memcpy(desktop->saved_surface, packet->mapping, packet->length);
    } else {
      desktop->saved_surface = packet->bytes;
      packet->bytes = NULL;
    }
  } else if (packet->kind == PACKET_VIDEO_FRAME && desktop->saved_surface) {
    if (desktop->saved_video == desktop->saved_surface) {
      Uint8 *overlay = SDL_realloc(desktop->saved_surface, (size_t)bytes + desktop->saved_surface_offset);
      if (!overlay) {
        release_scene(desktop);
        return;
      }
      desktop->saved_surface = overlay;
    } else {
      SDL_free(desktop->saved_video);
    }
    desktop->saved_video = packet->bytes;
    desktop->saved_video_offset = FRAME_HEADER;
    packet->bytes = NULL;
  } else if (packet->kind == PACKET_VIDEO_SCENE) {
    if (read_u32(packet->bytes) != 0) {
      release_scene(desktop);
      desktop->saved_video = packet->bytes;
      desktop->saved_video_offset = SCENE_HEADER + (Uint32)bytes;
    } else if (!desktop->saved_video) {
      release_scene(desktop);
      return;
    } else if (desktop->blocks) {
      release_blocks(desktop);
    } else if (desktop->saved_video == desktop->saved_surface) {
      SDL_memmove(desktop->saved_video, desktop->saved_video + desktop->saved_video_offset, (size_t)video);
      Uint8 *frame = SDL_realloc(desktop->saved_video, (size_t)video);
      if (!frame) {
        release_scene(desktop);
        return;
      }
      desktop->saved_video = frame;
      desktop->saved_video_offset = 0;
    } else {
      SDL_free(desktop->saved_surface);
    }
    desktop->saved_surface = packet->bytes;
    desktop->saved_surface_offset = SCENE_HEADER;
    packet->bytes = NULL;
  }
}

static bool scene_matches_window(Desktop *desktop) {
  if ((!desktop->home && !desktop->store && !desktop->saved_surface && !desktop->blocks) || !desktop->surface_token || (desktop->video_token && !desktop->saved_video)) return false;
  int width, height, pixel_width, pixel_height;
  if (!SDL_GetWindowSize(desktop->window, &width, &height) ||
      !SDL_GetWindowSizeInPixels(desktop->window, &pixel_width, &pixel_height) ||
      width != desktop->saved_width || height != desktop->saved_height ||
      pixel_width != desktop->saved_pixels_width || pixel_height != desktop->saved_pixels_height) return false;
  return true;
}

static bool restore_scene(Desktop *desktop, bool *upload) {
  if (!scene_matches_window(desktop)) return false;
  if (desktop->store) {
    SceneStore *store = desktop->store;
    if (!scene_attach(store, desktop->renderer, &desktop->surface)) {
      *upload = true;
      SDL_Texture *view = NULL;
      SceneStore *next = scene_create(desktop->renderer, store->width, store->height, &view);
      size_t pitch;
      Uint8 *source = scene_lock(store, &pitch);
      bool copied = false;
      if (source && next) {
        size_t stride;
        Uint8 *target = scene_lock(next, &stride);
        if (target) {
          copied = SDL_ConvertPixels(store->width, store->height, store->format, source, (int)pitch, next->format, target, (int)stride);
          scene_unlock(next);
        }
      }
      if (source) scene_unlock(store);
      if (!copied) {
        SDL_DestroyTexture(view);
        scene_drop(next);
        return false;
      }
      scene_drop(store);
      desktop->store = next;
      desktop->surface = view;
    }
    desktop->restored_token = desktop->surface_token;
    return true;
  }
  *upload = true;
  if (desktop->home) {
    if (!display_home(desktop, desktop->home, desktop->surface_token)) return false;
  } else if (desktop->blocks) {
    if (!restore_blocks(desktop)) return false;
  } else if (!put_texture(desktop->renderer, &desktop->surface, &desktop->surface_width, &desktop->surface_height,
      desktop->surface_width, desktop->surface_height, desktop->saved_surface + desktop->saved_surface_offset)) return false;
  if (!SDL_SetTextureBlendMode(desktop->surface, desktop->video_token ? SDL_BLENDMODE_BLEND : SDL_BLENDMODE_NONE)) return false;
  if (desktop->video_token && !put_video(desktop, desktop->video_width, desktop->video_height, desktop->video_token,
      desktop->saved_video + desktop->saved_video_offset)) return false;
  desktop->restored_token = desktop->surface_token;
  return true;
}

static bool put_video_scene(Desktop *desktop, const Packet *packet) {
  const Uint32 width = read_u32(packet->bytes);
  const Uint32 height = read_u32(packet->bytes + 4);
  const Uint32 token = read_u32(packet->bytes + 8);
  const Uint64 video = image_size(width, height);
  const Uint64 base = image_size(packet->width, packet->height);
  const bool reuse = width == 0 && height == 0 && token == 0;
  if (reuse && desktop->video == NULL) {
    printf("video-scene-resync %u\n", packet->token);
    return true;
  }
  if ((!reuse && (video == 0 || token == 0 || token == packet->token || token - packet->token >= 0x80000000u))
      || packet->length != base + video + SCENE_HEADER) {
    return SDL_SetError("Invalid video scene");
  }
  SDL_FRect rect;
  if (!read_video_rect(packet->bytes + 12, &rect)) return SDL_SetError("Invalid video rectangle");
  desktop->video_rect = rect;
  if (!put_base(desktop, packet, packet->bytes + SCENE_HEADER, SDL_BLENDMODE_BLEND)) return false;
  if (desktop->interrupt_upload) return SDL_SetError("Video upload interrupted");
  return reuse || put_video(desktop, width, height, token, packet->bytes + SCENE_HEADER + base);
}

static bool put_surface_patch(Desktop *desktop, const Packet *packet) {
  const bool video = packet->kind == PACKET_VIDEO_SCENE_PATCH;
  const Uint8 *pixels = packet->mapping ? packet->mapping + PATCH_OFFSET : packet->bytes;
  const Uint32 base = read_u32(packet->bytes);
  const Uint32 count = read_u32(packet->bytes + 4);
  SDL_FRect video_rect;
  if (packet->token == 0 || base == 0 || packet->token == base || count == 0 || count > SCENE_PATCH_LIMIT
      || (video && !read_video_rect(packet->bytes + 8, &video_rect))) return SDL_SetError("Invalid scene patch header");
  size_t offset = SCENE_PATCH_HEADER + count * SCENE_PATCH_RECT;
  if (offset > packet->length) return SDL_SetError("Incomplete scene patch rectangles");
  SDL_Rect rects[2 * SCENE_PATCH_LIMIT];
  size_t offsets[2 * SCENE_PATCH_LIMIT];
  for (Uint32 i = 0; i < count; i++) {
    const Uint8 *descriptor = packet->bytes + SCENE_PATCH_HEADER + i * SCENE_PATCH_RECT;
    const Uint32 x = read_u32(descriptor);
    const Uint32 y = read_u32(descriptor + 4);
    const Uint32 w = read_u32(descriptor + 8);
    const Uint32 h = read_u32(descriptor + 12);
    if (x >= packet->width || y >= packet->height || w == 0 || h == 0
        || w > packet->width - x || h > packet->height - y) return SDL_SetError("Invalid scene patch rectangle");
    const size_t bytes = (size_t)w * h * 4;
    if (bytes > packet->length - offset) return SDL_SetError("Incomplete scene patch pixels");
    rects[i] = (SDL_Rect){ (int)x, (int)y, (int)w, (int)h };
    offsets[i] = offset;
    offset += bytes;
  }
  if (offset != packet->length) return SDL_SetError("Unexpected scene patch payload");
  if ((!desktop->surface && !desktop->store) || (desktop->video != NULL) != video || desktop->surface_token != base || desktop->presented != base
      || (Uint32)desktop->surface_width != packet->width || (Uint32)desktop->surface_height != packet->height) {
    printf("%s %u\n", video ? "video-scene-resync" : "surface-resync", packet->token);
    return true;
  }
  int row = desktop->surface_row;
  const int height = desktop->surface_height;
  if (packet->kind == PACKET_SCROLL) {
    const Sint32 delta = (Sint32)read_u32(packet->bytes + 8);
    if (!delta || delta <= -height || delta >= height) return SDL_SetError("Invalid scroll delta");
    row = (row + height + delta) % height;
  }
  Uint32 parts = count;
  if (row) {
    for (Uint32 i = 0; i < count; ++i) {
      SDL_Rect *r = &rects[i];
      r->y = (r->y + row) % height;
      const int overflow = r->y + r->h - height;
      if (overflow > 0) {
        r->h -= overflow;
        rects[parts] = (SDL_Rect){ r->x, 0, r->w, overflow };
        offsets[parts++] = offsets[i] + (size_t)r->h * r->w * 4;
      }
    }
  }
  if (desktop->store) {
    if (desktop->interrupt_upload) return SDL_SetError("Patch upload interrupted");
    if (!scene_write(desktop->store, pixels, rects, offsets, parts)) return SDL_SetError("Cannot write page surface");
  } else for (Uint32 i = 0; i < parts; i++) {
    if (!SDL_UpdateTexture(desktop->surface, &rects[i], pixels + offsets[i], rects[i].w * 4)) return false;
    if (desktop->interrupt_upload) return SDL_SetError("Patch upload interrupted");
  }
  if (desktop->blocks) {
    const size_t video_size = video ? (size_t)image_size(desktop->video_width, desktop->video_height) : 0;
    for (Uint32 i = 0; i < parts && desktop->blocks; i++) {
      const SDL_Rect r = rects[i];
      for (int y = 0; y < r.h; y++) {
        if (!save_blocks(desktop, (size_t)(r.y + y) * packet->width + r.x,
            pixels + offsets[i] + (size_t)y * r.w * 4, (size_t)r.w, video_size)) {
          release_scene(desktop);
          break;
        }
      }
    }
  } else if (desktop->saved_surface) {
    for (Uint32 i = 0; i < parts; i++) {
      const SDL_Rect r = rects[i];
      if (!r.x && (Uint32)r.w == packet->width) {
        SDL_memcpy(desktop->saved_surface + desktop->saved_surface_offset + (size_t)r.y * r.w * 4,
            pixels + offsets[i], (size_t)r.w * r.h * 4);
        continue;
      }
      for (int y = 0; y < r.h; y++) {
        SDL_memcpy(desktop->saved_surface + desktop->saved_surface_offset + ((size_t)(r.y + y) * packet->width + r.x) * 4,
          pixels + offsets[i] + (size_t)y * r.w * 4, (size_t)r.w * 4);
      }
    }
  }
  desktop->surface_row = row;
  if (video) desktop->video_rect = video_rect;
  desktop->surface_token = packet->token;
  return true;
}

static bool put_frame(Desktop *desktop, const Packet *packet) {
  if (packet->kind == PACKET_VIDEO_SCENE) return put_video_scene(desktop, packet);
  if (packet->kind == PACKET_VIDEO_SCENE_PATCH || packet->kind == PACKET_SCROLL || packet->kind == PACKET_SURFACE_PATCH) return put_surface_patch(desktop, packet);
  if (packet->kind == PACKET_VIDEO_FRAME) {
    if (desktop->video == NULL || read_u32(packet->bytes) != desktop->surface_token) {
      printf("video-frame-skipped %u %u\n", read_u32(packet->bytes), packet->token);
      return true;
    }
    return put_video(desktop, packet->width, packet->height, packet->token, packet->bytes + FRAME_HEADER);
  }
  SDL_DestroyTexture(desktop->video);
  desktop->video = NULL;
  desktop->video_token = 0;
  return put_base(desktop, packet, packet->mapping ? packet->mapping : packet->bytes, SDL_BLENDMODE_NONE);
}

static bool send_capture_bytes(const void *data, size_t length) {
  const Uint8 *bytes = data;
  while (length > 0) {
    const ssize_t count = write(JOURNEY_OUTPUT, bytes, length);
    if (count < 0 && errno == EINTR) continue;
    if (count <= 0) return false;
    bytes += count;
    length -= (size_t)count;
  }
  return true;
}

static bool send_capture(SDL_Surface *surface, Uint32 token) {
  Uint32 header[] = { SDL_Swap32LE(token), SDL_Swap32LE((Uint32)surface->w), SDL_Swap32LE((Uint32)surface->h) };
  if (!send_capture_bytes(header, sizeof header)) return false;
  const Uint8 *pixels = surface->pixels;
  for (int row = 0; row < surface->h; row++) {
    if (!send_capture_bytes(pixels + (size_t)row * surface->pitch, (size_t)surface->w * 4)) return false;
  }
  return true;
}

static void discard_spare(Desktop *desktop) {
  scene_drop(desktop->spare_store);
  desktop->spare_store = NULL;
  SDL_DestroyTexture(desktop->spare);
  desktop->spare = NULL;
  desktop->spare_token = desktop->retain_token = 0;
}

static void retain_surface(Desktop *desktop) {
  const Uint32 token = desktop->retain_token;
  if (!token) return;
  discard_spare(desktop);
  if ((!desktop->surface && !desktop->store) || desktop->home || desktop->video || token != desktop->surface_token ||
      token != desktop->presented || image_size(desktop->surface_width, desktop->surface_height) > (8u << 20) ||
      standby_pressure()) return;
  desktop->spare_store = desktop->store;
  desktop->store = NULL;
  desktop->spare = desktop->surface;
  desktop->spare_token = token;
  desktop->spare_row = desktop->surface_row;
  desktop->spare_width = desktop->surface_width;
  desktop->spare_height = desktop->surface_height;
  desktop->surface = NULL;
}

static bool recall_surface(Desktop *desktop, const Packet *packet) {
  if ((!desktop->spare && !desktop->spare_store) || desktop->spare_token != read_u32(packet->bytes) ||
      desktop->spare_width != (int)packet->width || desktop->spare_height != (int)packet->height) return false;
  SceneStore *store = desktop->spare_store;
  if (store && !desktop->spare && !scene_attach(store, desktop->renderer, &desktop->spare)) {
    discard_spare(desktop);
    return false;
  }
  desktop->spare_store = NULL;
  SDL_Texture *restored = desktop->spare;
  const int row = desktop->spare_row;
  desktop->spare = NULL;
  desktop->spare_token = 0;
  retain_surface(desktop);
  SDL_DestroyTexture(desktop->surface);
  SDL_DestroyTexture(desktop->video);
  desktop->video = NULL;
  desktop->video_token = desktop->video_presented = 0;
  release_scene(desktop);
  desktop->store = store;
  if (store && (!SDL_GetWindowSize(desktop->window, &desktop->saved_width, &desktop->saved_height) ||
      !SDL_GetWindowSizeInPixels(desktop->window, &desktop->saved_pixels_width, &desktop->saved_pixels_height))) desktop->saved_width = 0;
  desktop->surface = restored;
  desktop->surface_row = row;
  desktop->surface_width = (int)packet->width;
  desktop->surface_height = (int)packet->height;
  desktop->surface_token = desktop->last_frame = packet->token;
  return true;
}

static void detach_textures(Desktop *desktop, bool recovering) {
  if (recovering && desktop->spare_store && !standby_pressure()) {
    SDL_DestroyTexture(desktop->spare);
    desktop->spare = NULL;
  } else discard_spare(desktop);
  SDL_DestroyTexture(desktop->surface);
  SDL_DestroyTexture(desktop->video);
  desktop->surface = NULL;
  desktop->video = NULL;
#ifdef __APPLE__
  SDL_DestroyTexture(desktop->address_texture);
  desktop->address_texture = NULL;
  desktop->last_line[0] = 0;
#endif
}

static void release_textures(Desktop *desktop) {
  detach_textures(desktop, false);
}

static bool can_draw_window(Desktop *desktop) {
  const SDL_WindowFlags blockers = SDL_GetWindowFlags(desktop->window)
    & (SDL_WINDOW_HIDDEN | SDL_WINDOW_MINIMIZED | SDL_WINDOW_OCCLUDED);
  if (!desktop->checked_visibility || blockers != desktop->draw_blockers) {
    desktop->checked_visibility = true;
    desktop->draw_blockers = blockers;
    if (blockers & (SDL_WINDOW_HIDDEN | SDL_WINDOW_MINIMIZED)) {
      release_scene(desktop);
      release_textures(desktop);
      desktop->surface_token = desktop->video_token = desktop->video_presented = 0;
      desktop->video_read_at = desktop->video_received_at = desktop->video_handled_at = 0;
    } else if (!blockers && !desktop->surface && !desktop->store) {
      desktop->presented = 0;
    }
    printf("window-visibility %d %d %d %d %llu\n", blockers == 0,
           (blockers & SDL_WINDOW_HIDDEN) != 0, (blockers & SDL_WINDOW_MINIMIZED) != 0,
           (blockers & SDL_WINDOW_OCCLUDED) != 0, (unsigned long long)SDL_GetTicksNS());
  }
  return blockers == 0;
}

#ifdef __APPLE__
static void sample_window_clock(Desktop *desktop, Uint64 now) {
  if (desktop->clock_sample_at != 0 && now - desktop->clock_sample_at < 5000000000ULL) return;
  mach_timebase_info_data_t scale;
  if (mach_timebase_info(&scale) != KERN_SUCCESS || scale.denom == 0) return;
  const Uint64 before = SDL_GetTicksNS();
  const Uint64 host = mach_absolute_time();
  const Uint64 after = SDL_GetTicksNS();
  desktop->clock_sample_at = after;
  printf("window-clock %llu %llu %llu %u %u\n", (unsigned long long)before, (unsigned long long)host,
         (unsigned long long)after, scale.numer, scale.denom);
}
#endif

static const char *renderer_label(SDL_Renderer *renderer) {
  const char *name = SDL_GetRendererName(renderer);
  return name ? name : "unknown";
}

static void schedule_acceleration(Desktop *desktop) {
  const char *name = renderer_label(desktop->renderer);
  if (SDL_strcmp(name, "software") != 0 && SDL_strcmp(name, "unknown") != 0 && SDL_strlen(name) < sizeof desktop->preferred_renderer) {
    SDL_strlcpy(desktop->preferred_renderer, name, sizeof desktop->preferred_renderer);
  }
  if (!desktop->preferred_renderer[0] || SDL_strcmp(name, "software") != 0) {
    desktop->retry_acceleration = 0;
    return;
  }
  const Uint64 now = SDL_GetTicks();
  if (!desktop->retry_interval) desktop->retry_interval = 5000;
  else desktop->retry_interval = SDL_min(60000u, desktop->retry_interval * 2);
  desktop->retry_acceleration = now + desktop->retry_interval;
}

static bool defer_renderer(Desktop *desktop) {
  release_textures(desktop);
  if (desktop->renderer) SDL_DestroyRenderer(desktop->renderer);
  desktop->renderer = NULL;
  desktop->restored_token = desktop->presented = desktop->video_presented = 0;
  desktop->awaiting_resume = true;
  desktop->retry_present = 0;
  desktop->display_delay = desktop->display_delay ? SDL_min(8000u, desktop->display_delay * 2) : 250;
  desktop->retry_display = SDL_GetTicks() + desktop->display_delay;
  printf("renderer-unavailable %u\n", desktop->display_delay);
  return true;
}

static void reset_scene(Desktop *desktop) {
  desktop->awaiting_resume = false;
  desktop->retry_present = 0;
  release_scene(desktop);
  SDL_DestroyTexture(desktop->surface);
  SDL_DestroyTexture(desktop->video);
  desktop->surface = desktop->video = NULL;
  desktop->presented = desktop->surface_token = 0;
  desktop->video_presented = desktop->video_token = 0;
  desktop->surface_width = desktop->surface_height = 0;
  desktop->video_width = desktop->video_height = 0;
  desktop->video_read_at = desktop->video_received_at = desktop->video_handled_at = 0;
  printf("renderer-reset %s %u\n", renderer_label(desktop->renderer), desktop->recoveries);
  send_viewport(desktop->window);
}

static bool recover_renderer(Desktop *desktop, bool recreate) {
  const Uint64 now = SDL_GetTicks();
  if (!can_draw_window(desktop)) return desktop->retry_display || defer_renderer(desktop);
  if (desktop->retry_display) {
    if (now < desktop->retry_display) return true;
    desktop->retry_display = 0;
    desktop->consecutive_failures = 0;
    recreate = true;
  }
  if (!desktop->retry_acceleration && now - desktop->last_recovery > 60000) desktop->retry_interval = 0;
  if (now - desktop->last_recovery > 5000) desktop->recoveries = 0;
  desktop->last_recovery = now;
  desktop->recoveries++;
  if (++desktop->consecutive_failures > 4) return defer_renderer(desktop);
  detach_textures(desktop, true);
  if (recreate || desktop->consecutive_failures > 1) {
    const bool retry = desktop->retry_acceleration != 0 && now >= desktop->retry_acceleration;
    if (desktop->renderer) SDL_DestroyRenderer(desktop->renderer);
    if (retry && SDL_WindowHasSurface(desktop->window)) SDL_DestroyWindowSurface(desktop->window);
    desktop->renderer = desktop->consecutive_failures < 2 && (retry || !desktop->retry_acceleration)
      ? SDL_CreateRenderer(desktop->window, retry ? desktop->preferred_renderer : NULL) : NULL;
    if (desktop->renderer == NULL) desktop->renderer = SDL_CreateRenderer(desktop->window, "software");
    if (desktop->renderer == NULL) return defer_renderer(desktop);
  }
  bool upload = false;
  bool restored = restore_scene(desktop, &upload);
  if (!restored && upload && SDL_strcmp(renderer_label(desktop->renderer), "software") != 0) {
    detach_textures(desktop, true);
    SDL_DestroyRenderer(desktop->renderer);
    desktop->renderer = SDL_CreateRenderer(desktop->window, "software");
    if (!desktop->renderer) desktop->renderer = SDL_CreateRenderer(desktop->window, NULL);
    if (!desktop->renderer) return defer_renderer(desktop);
    restored = restore_scene(desktop, &upload);
  }
#ifdef __APPLE__
  SDL_SetAtomicInt(&metal_frame_size, SDL_strcmp(renderer_label(desktop->renderer), "metal") ? 0 :
    restored && desktop->store ? (desktop->store->width << 16) | desktop->store->height : -1);
#endif
  schedule_acceleration(desktop);
  if (restored) {
    desktop->retry_present = SDL_GetTicks() + 16;
    return true;
  }
  reset_scene(desktop);
  return true;
}

static bool upload_frame(Desktop *desktop, const Packet *packet) {
  const int width = desktop->surface_width, height = desktop->surface_height, row = desktop->surface_row;
  const int video_width = desktop->video_width, video_height = desktop->video_height;
  const Uint32 surface = desktop->surface_token, video = desktop->video_token;
  const SDL_FRect rect = desktop->video_rect;
  for (int attempt = 0; attempt < 3; ++attempt) {
    const bool uploaded = put_frame(desktop, packet);
    const bool interrupted = desktop->interrupt_upload;
    desktop->interrupt_upload = false;
    if (uploaded) {
      if (attempt) desktop->restored_token = desktop->surface_token;
      return true;
    }
    if (!interrupted) fprintf(stderr, "Shia surface: %s\n", SDL_GetError());
    desktop->surface_width = width;
    desktop->surface_height = height;
    desktop->video_width = video_width;
    desktop->video_height = video_height;
    desktop->surface_row = row;
    desktop->surface_token = surface;
    desktop->video_token = video;
    desktop->video_rect = rect;
    if (attempt == 2) release_scene(desktop);
    if (!recover_renderer(desktop, true)) return false;
    if (!desktop->restored_token) return true;
  }
  return false;
}

static bool draw(Desktop *desktop, Uint32 capture_token) {
  if (!can_draw_window(desktop)) {
    if (capture_token != 0) printf("journey-capture-rejected %u\n", capture_token);
    return true;
  }
  if (desktop->retry_display) {
    if (capture_token) printf("journey-capture-rejected %u\n", capture_token);
    return recover_renderer(desktop, true);
  }
  if (desktop->retry_acceleration && SDL_GetTicks() >= desktop->retry_acceleration &&
      !desktop->consecutive_failures && scene_matches_window(desktop)) {
    if (!recover_renderer(desktop, true)) return false;
    if (!desktop->renderer) return true;
  }
  if ((desktop->awaiting_resume || desktop->restored_token) && (!desktop->restored_token ||
      desktop->restored_token != desktop->surface_token || !scene_matches_window(desktop))) reset_scene(desktop);
  if (desktop->retry_present) desktop->retry_present = SDL_GetTicks() + 250;
  SDL_Renderer *renderer = desktop->renderer;
  const bool trace_video = desktop->video_received_at != 0 && desktop->video_token != desktop->video_presented;
  const Uint64 draw_at = trace_video ? SDL_GetTicksNS() : 0;
  int width, height, pixel_width, pixel_height;
  if (!SDL_GetWindowSize(desktop->window, &width, &height)
      || width <= 0 || height <= TOOLBAR_HEIGHT) return true;
  if (!SDL_GetRenderOutputSize(renderer, &pixel_width, &pixel_height)) return recover_renderer(desktop, true);
  if (pixel_width <= 0 || pixel_height <= 0) return true;
  const float scale_x = (float)pixel_width / width;
  const float scale_y = (float)pixel_height / height;
  if (!SDL_SetRenderScale(renderer, scale_x, scale_y)) return recover_renderer(desktop, true);
  SDL_SetRenderDrawColor(renderer, 255, 255, 255, 255);
  const bool software = desktop->store && desktop->store->cpu;
  bool rendered = software || SDL_RenderClear(renderer);
  if (software) {
    rendered = scene_blit(renderer, desktop->window, desktop->store->cpu, desktop->surface_row,
      (int)lroundf(TOOLBAR_HEIGHT * scale_y));
  } else if (desktop->surface != NULL) {
    const SDL_FRect target = { 0, TOOLBAR_HEIGHT, (float)width, (float)(height - TOOLBAR_HEIGHT) };
    if (desktop->video != NULL) {
      const float x_scale = target.w / (float)desktop->surface_width;
      const float y_scale = target.h / (float)desktop->surface_height;
      const SDL_FRect rect = { desktop->video_rect.x * x_scale, target.y + desktop->video_rect.y * y_scale,
        desktop->video_rect.w * x_scale, desktop->video_rect.h * y_scale };
      rendered = rendered && SDL_RenderTexture(renderer, desktop->video, NULL, &rect);
    }
    if (desktop->surface_row) {
      const float row = (float)desktop->surface_row;
      const float rows = (float)desktop->surface_height;
      const float split = target.h * (rows - row) / rows;
      const SDL_FRect top = { 0, row, (float)desktop->surface_width, rows - row };
      const SDL_FRect bottom = { 0, 0, top.w, row };
      const SDL_FRect first = { 0, target.y, target.w, split };
      const SDL_FRect second = { 0, target.y + split, target.w, target.h - split };
      rendered = rendered && SDL_RenderTexture(renderer, desktop->surface, &top, &first) &&
        SDL_RenderTexture(renderer, desktop->surface, &bottom, &second);
    } else rendered = rendered && SDL_RenderTexture(renderer, desktop->surface, NULL, &target);
  }
  SDL_SetRenderDrawColor(renderer, 20, 26, 36, 255);
  const SDL_FRect toolbar = { 0, 0, (float)width, TOOLBAR_HEIGHT };
  SDL_RenderFillRect(renderer, &toolbar);
  SDL_SetRenderDrawColor(renderer, desktop->editing_address ? 53 : 38, 49, 67, 255);
  const SDL_FRect address = { ADDRESS_LEFT, 6, (float)width - ADDRESS_LEFT - 100, 26 };
  SDL_RenderFillRect(renderer, &address);
  SDL_SetRenderDrawColor(renderer, 234, 238, 245, 255);
  SDL_RenderLine(renderer, 10, 19, 23, 19);
  SDL_RenderLine(renderer, 10, 19, 16, 13);
  SDL_RenderLine(renderer, 10, 19, 16, 25);
  SDL_RenderLine(renderer, 40, 19, 53, 19);
  SDL_RenderLine(renderer, 53, 19, 47, 13);
  SDL_RenderLine(renderer, 53, 19, 47, 25);
  SDL_FPoint reload[24];
  for (int i = 0; i < 24; ++i) {
    const float angle = 0.12f + i * 0.24f;
    reload[i] = (SDL_FPoint){ 78 + 6 * SDL_cosf(angle), 19 + 6 * SDL_sinf(angle) };
  }
  SDL_RenderLines(renderer, reload, 24);
  SDL_RenderLine(renderer, 84, 16, 84, 11);
  SDL_RenderLine(renderer, 84, 16, 79, 16);
  SDL_RenderLine(renderer, width - 18, 13, width - 18, 25);
  SDL_RenderLine(renderer, width - 24, 19, width - 12, 19);
  for (int y = 14; y <= 24; y += 5) {
    SDL_RenderLine(renderer, width - 58, y, width - 56, y);
    SDL_RenderLine(renderer, width - 53, y, width - 44, y);
  }
  SDL_SetRenderDrawColor(renderer, desktop->bookmarked ? 255 : 150, desktop->bookmarked ? 203 : 169, desktop->bookmarked ? 76 : 190, 255);
  const float star = width - 83;
  const SDL_FPoint bookmark[] = { {star - 5, 26}, {star - 5, 12}, {star + 5, 12}, {star + 5, 26}, {star, 22}, {star - 5, 26} };
  SDL_RenderLines(renderer, bookmark, SDL_arraysize(bookmark));
  if (desktop->bookmarked) {
    for (int i = -4; i <= 4; ++i) SDL_RenderLine(renderer, star + i, 12, star + i, 22 + SDL_abs(i));
  }
  Address *field = desktop->draft.composing ? &desktop->preedit : &desktop->draft;
  const char *text = desktop->editing_address ? field->text : desktop->error[0] != 0 ? desktop->error : desktop->address;
  float origin = ADDRESS_LEFT + 8;
  if (desktop->editing_address && desktop->mark_index) {
    char counter[32];
    SDL_snprintf(counter, sizeof counter, "%u/%u", desktop->mark_index, desktop->mark_count);
    SDL_RenderDebugText(renderer, origin, 15, counter);
    origin += 8 * (SDL_strlen(counter) + 1);
  }
  const size_t capacity = (size_t)SDL_max(1, (address.x + address.w - origin - 6) / 8);
  size_t first = 0;
  if (desktop->editing_address) {
    const size_t column = SDL_utf8strnlen(text, field->cursor);
    const size_t selected = SDL_utf8strnlen(text, field->anchor);
    const size_t start = field->cursor == SDL_strlen(text) && field->anchor == 0 ? 0 :
      SDL_clamp(SDL_utf8strnlen(text, field->first), column > capacity ? column - capacity : 0, column);
    first = field->first = address_offset(text, start);
    const float left = origin + 8 * (SDL_clamp(SDL_min(column, selected), start, start + capacity) - start);
    const float right = origin + 8 * (SDL_clamp(SDL_max(column, selected), start, start + capacity) - start);
    SDL_SetRenderDrawColor(renderer, 67, 120, 198, 255);
    const SDL_FRect selection = { left, 9, SDL_max(1, right - left), 20 };
    SDL_RenderFillRect(renderer, &selection);
    const SDL_Rect area = { (int)origin, 6, (int)capacity * 8, 26 };
    SDL_SetTextInputArea(desktop->window, &area, (int)(column - start) * 8);
  }
  char visible[ADDRESS_LIMIT + 1];
  SDL_utf8strlcpy(visible, text + first, address_offset(text + first, capacity) + 1);
  SDL_SetRenderDrawColor(renderer, 234, 238, 245, 255);
#ifdef __APPLE__
  if (SDL_strcmp(visible, desktop->last_line) != 0) {
    SDL_DestroyTexture(desktop->address_texture);
    desktop->address_texture = shia_address_texture(renderer, visible);
    SDL_strlcpy(desktop->last_line, visible, sizeof desktop->last_line);
  }
  if (desktop->address_texture != NULL) {
    const SDL_FRect line = { origin, 9, desktop->address_texture->w / 2.0f, 20 };
    SDL_RenderTexture(renderer, desktop->address_texture, NULL, &line);
  } else
#endif
  if (visible[0]) SDL_RenderDebugText(renderer, origin, 15, visible);
  SDL_Surface *capture = NULL;
  if (capture_token != 0 && capture_token == desktop->surface_token && capture_token == desktop->presented
      && desktop->surface_width == pixel_width && desktop->surface_height == pixel_height - (int)lroundf(TOOLBAR_HEIGHT * scale_y)) {
    const SDL_Rect area = { 0, pixel_height - desktop->surface_height, desktop->surface_width, desktop->surface_height };
    SDL_Surface *target = SDL_RenderReadPixels(renderer, &area);
    if (target != NULL) {
      capture = SDL_ConvertSurface(target, SDL_PIXELFORMAT_RGBA32);
      SDL_DestroySurface(target);
    }
  }
  const Uint64 present_at = trace_video ? SDL_GetTicksNS() : 0;
  if (trace_video) SDL_FlushRenderer(renderer);
  const Uint64 submit_at = trace_video ? SDL_GetTicksNS() : 0;
  const bool presented = rendered && SDL_RenderPresent(renderer);
  if (presented && !desktop->initial_drawn) {
    desktop->initial_drawn = true;
    const Uint64 tick = SDL_GetTicksNS();
    if (desktop->trace_start) trace_entry("submit-clock");
    if (desktop->trace_start) fprintf(stderr, "[shia-desktop] {\"event\":\"native-first-submit\",\"home\":%s,\"nativeNs\":%llu}\n",
      desktop->home ? "true" : "false", (unsigned long long)(tick - desktop->started));
    if (desktop->home) printf("window-home %llu %llu\n", (unsigned long long)tick, (unsigned long long)(tick - desktop->started));
    printf("window-drawn %llu %llu\n", (unsigned long long)tick, (unsigned long long)(tick - desktop->started));
  }
  if (presented) {
    desktop->retry_present = 0;
    if ((desktop->surface || desktop->store) && desktop->surface_token != 0) {
      desktop->content_drawn = true;
      desktop->consecutive_failures = 0;
      desktop->display_delay = 0;
    }
    const unsigned long long now = (unsigned long long)SDL_GetTicksNS();
    if (desktop->restored_token) {
      if (desktop->restored_token == desktop->surface_token) {
        desktop->awaiting_resume = false;
        printf("renderer-restored %u %u %s %u %s\n", desktop->surface_token, desktop->video_token,
          renderer_label(renderer), desktop->recoveries, desktop->store ? desktop->store->cpu ? "surface" : "iosurface" : "texture");
      }
      desktop->restored_token = 0;
    }
    if (desktop->surface_token != desktop->presented) {
      desktop->presented = desktop->surface_token;
      desktop->surface_presented_at = now;
      printf("presented %u %llu\n", desktop->presented, now);
      if (desktop->pending_motion) {
        desktop->pending_motion = false;
        if (desktop->home && desktop->presented) printf("pointer %u 0 %.3f %.3f\n",
          desktop->presented, (double)desktop->motion_x, (double)desktop->motion_y);
      }
    }
    if (desktop->video_token != 0 && desktop->video_token != desktop->video_presented) {
      desktop->video_presented = desktop->video_token;
      desktop->video_presented_at = now;
      if (trace_video) {
#ifdef __APPLE__
        sample_window_clock(desktop, now);
#endif
        printf("video-presented %u %u %llu %llu %llu %llu %llu %llu %llu\n", desktop->surface_token, desktop->video_token, now,
          (unsigned long long)desktop->video_read_at, (unsigned long long)desktop->video_received_at, (unsigned long long)desktop->video_handled_at,
          (unsigned long long)draw_at, (unsigned long long)present_at, (unsigned long long)submit_at);
      } else {
        printf("video-presented %u %u %llu\n", desktop->surface_token, desktop->video_token, now);
      }
    }
  }
  if (capture_token != 0 && (!presented || capture == NULL || !send_capture(capture, capture_token))) {
    printf("journey-capture-rejected %u\n", capture_token);
  }
  SDL_DestroySurface(capture);
  return presented || !can_draw_window(desktop) || recover_renderer(desktop, true);
}

static void send_composition(const char *phase, int start, int length, const char *text) {
  flockfile(stdout);
  printf("composition %s %d %d ", phase, start, length);
  send_text("", text);
  funlockfile(stdout);
}

static void cancel_page_composition(Desktop *desktop) {
  if (!desktop->page_composing) return;
  const bool clear_system = !desktop->composition_clear_pending;
  desktop->page_composing = false;
  desktop->composition_clear_pending = false;
  send_composition("cancel", -1, -1, "");
  if (clear_system) SDL_ClearComposition(desktop->window);
}

static void edit_composition(Desktop *desktop, const SDL_TextEditingEvent *edit) {
  if (desktop->editing_address) {
    desktop->draft.composing = edit->text[0] != 0;
    if (desktop->draft.composing) {
      desktop->preedit = desktop->draft;
      const size_t left = SDL_min(desktop->draft.cursor, desktop->draft.anchor);
      address_replace(&desktop->preedit, edit->text);
      desktop->preedit.anchor = left;
    }
    return;
  }
  if (edit->text[0] == 0) {
    desktop->composition_clear_pending = desktop->page_composing;
    return;
  }
  if (desktop->composition_clear_pending) cancel_page_composition(desktop);
  send_composition(desktop->page_composing ? "update" : "start", edit->start, edit->length, edit->text);
  desktop->page_composing = true;
}

static void address_focus(Desktop *desktop) {
  cancel_page_composition(desktop);
  address_select(&desktop->draft, desktop->address);
  desktop->editing_address = true;
  desktop->mark_index = 0;
  desktop->page_keys = 0;
  int width;
  if (SDL_GetWindowSize(desktop->window, &width, NULL)) {
    const SDL_Rect area = { ADDRESS_LEFT, 6, width - ADDRESS_LEFT - 100, 26 };
    SDL_SetTextInputArea(desktop->window, &area, 0);
  }
}

static void enter_text(Desktop *desktop, const char *text) {
  if (!desktop->editing_address) {
    send_text("text ", text);
    return;
  }
  desktop->mark_index = 0;
  desktop->draft.composing = false;
  address_replace(&desktop->draft, text);
}

static void input_text(Desktop *desktop, const char *text) {
  if (desktop->page_composing) {
    desktop->page_composing = false;
    desktop->composition_clear_pending = false;
    send_composition("commit", -1, -1, text);
  } else enter_text(desktop, text);
}

static bool next_event(Desktop *desktop, SDL_Event *event) {
  if (desktop->composition_clear_pending) {
    if (SDL_PeepEvents(event, 1, SDL_GETEVENT, SDL_EVENT_FIRST, SDL_EVENT_LAST) > 0) return true;
    cancel_page_composition(desktop);
  }
  Uint64 deadline = desktop->retry_display ? desktop->retry_display : desktop->retry_present;
  if (!deadline && desktop->retry_acceleration && !desktop->consecutive_failures && scene_matches_window(desktop))
    deadline = desktop->retry_acceleration;
  if (deadline && !desktop->draw_blockers) {
    const Uint64 now = SDL_GetTicks();
    if (deadline <= now || !SDL_WaitEventTimeout(event, (Sint32)(deadline - now))) *event = (SDL_Event){ .type = SDL_EVENT_WINDOW_EXPOSED };
    return true;
  }
  return SDL_WaitEvent(event);
}

static void address_blur(Desktop *desktop) {
  if (!desktop->editing_address) return;
  desktop->editing_address = false;
  if (desktop->draft.composing) SDL_ClearComposition(desktop->window);
  SDL_SetTextInputArea(desktop->window, &desktop->page_input, 0);
}

static void page_clipboard(Desktop *desktop, const char *command, unsigned modifiers, const char *text) {
  if (text != NULL && SDL_strlen(text) > CLIPBOARD_LIMIT) return;
  flockfile(stdout);
  printf("clipboard %u %s %u ", desktop->presented, command, modifiers);
  send_text("", text == NULL ? "" : text);
  funlockfile(stdout);
}

static void page_key(Desktop *desktop, const SDL_KeyboardEvent *key) {
  const char *code;
  unsigned bit;
  switch (key->key) {
    case SDLK_RETURN: code = "Enter"; bit = 1u; break;
    case SDLK_KP_ENTER: code = "NumpadEnter"; bit = 2u; break;
    case SDLK_TAB: code = "Tab"; bit = 4u; break;
    case SDLK_UP: code = "ArrowUp"; bit = 8u; break;
    case SDLK_DOWN: code = "ArrowDown"; bit = 16u; break;
    case SDLK_HOME: code = "Home"; bit = 32u; break;
    case SDLK_END: code = "End"; bit = 64u; break;
    case SDLK_BACKSPACE: code = "Backspace"; bit = 128u; break;
    case SDLK_LEFT: code = "ArrowLeft"; bit = 256u; break;
    case SDLK_RIGHT: code = "ArrowRight"; bit = 512u; break;
    case SDLK_DELETE: code = "Delete"; bit = 1024u; break;
    case SDLK_Z: code = "KeyZ"; bit = 2048u; break;
    case SDLK_Y: code = "KeyY"; bit = 4096u; break;
    case SDLK_A: code = "KeyA"; bit = 8192u; break;
    case SDLK_PAGEUP: code = "PageUp"; bit = 16384u; break;
    case SDLK_PAGEDOWN: code = "PageDown"; bit = 32768u; break;
    case SDLK_SPACE: code = "Space"; bit = 65536u; break;
    default: return;
  }
  if (key->down) {
    if ((key->key == SDLK_Z || key->key == SDLK_Y || key->key == SDLK_A) &&
        (key->mod & (SDL_KMOD_CTRL | SDL_KMOD_GUI)) == 0) return;
    if (key->repeat && (desktop->page_keys & bit) == 0) return;
    desktop->page_keys |= bit;
  } else {
    if ((desktop->page_keys & bit) == 0) return;
    desktop->page_keys &= ~bit;
  }
  printf("key %s %s %d %d %d %d %d\n", key->down ? "down" : "up", code, key->repeat,
         (key->mod & SDL_KMOD_SHIFT) != 0, (key->mod & SDL_KMOD_CTRL) != 0,
         (key->mod & SDL_KMOD_ALT) != 0, (key->mod & SDL_KMOD_GUI) != 0);
}

static void keydown(Desktop *desktop, const SDL_KeyboardEvent *key) {
  const bool command = (key->mod & (SDL_KMOD_CTRL | SDL_KMOD_GUI)) != 0;
  if (desktop->editing_address && desktop->draft.composing) return;
  if (command && key->key == SDLK_D) {
    if (!key->repeat) puts("bookmark");
  } else if (command && key->key == SDLK_B && (key->mod & SDL_KMOD_SHIFT)) {
    if (!key->repeat) puts("bookmarks 0");
  } else if ((command && key->key == SDLK_L) || key->key == SDLK_F6) {
    address_focus(desktop);
  } else if (command && (key->key == SDLK_V || key->key == SDLK_C || key->key == SDLK_X)) {
    if (key->repeat) return;
    cancel_page_composition(desktop);
    const unsigned modifiers = ((key->mod & SDL_KMOD_CTRL) != 0 ? 1u : 0u) | ((key->mod & SDL_KMOD_GUI) != 0 ? 2u : 0u)
      | ((key->mod & SDL_KMOD_SHIFT) != 0 ? 4u : 0u) | ((key->mod & SDL_KMOD_ALT) != 0 ? 8u : 0u);
    if (key->key == SDLK_V) {
      if (!desktop->content_drawn && !desktop->editing_address) address_focus(desktop);
      char *text = SDL_GetClipboardText();
      if (desktop->editing_address) {
        if (text != NULL) enter_text(desktop, text);
      } else page_clipboard(desktop, "paste", modifiers, text);
      SDL_free(text);
    } else if (desktop->editing_address) {
      address_copy(&desktop->draft, key->key == SDLK_X);
    } else {
      page_clipboard(desktop, key->key == SDLK_X ? "cut" : "copy", modifiers, NULL);
    }
  } else if (command && key->key == SDLK_T) {
    cancel_page_composition(desktop);
    address_blur(desktop);
    if (!key->repeat) puts((key->mod & SDL_KMOD_SHIFT) ? "reopen" : "new");
  } else if (command && key->key == SDLK_W) {
    cancel_page_composition(desktop);
    address_blur(desktop);
    puts("close");
  } else if ((key->mod & SDL_KMOD_CTRL) != 0 && key->key == SDLK_TAB) {
    cancel_page_composition(desktop);
    address_blur(desktop);
    puts((key->mod & SDL_KMOD_SHIFT) != 0 ? "previous" : "next");
  } else if ((command && key->key == SDLK_R) || key->key == SDLK_F5) {
    cancel_page_composition(desktop);
    address_blur(desktop);
    puts("reload");
  } else if ((key->mod & SDL_KMOD_ALT) != 0 && key->key == SDLK_LEFT) {
    cancel_page_composition(desktop);
    puts("back");
  } else if ((key->mod & SDL_KMOD_ALT) != 0 && key->key == SDLK_RIGHT) {
    cancel_page_composition(desktop);
    puts("forward");
  } else if (desktop->editing_address) {
    Address *field = &desktop->draft;
    const bool shift = (key->mod & SDL_KMOD_SHIFT) != 0;
    if (command && key->key == SDLK_A) {
      field->anchor = 0;
      field->cursor = SDL_strlen(field->text);
    } else if (key->key == SDLK_ESCAPE) address_blur(desktop);
    else if (key->key == SDLK_UP || key->key == SDLK_DOWN) {
      puts(!desktop->mark_index ? "bookmarks 0" : key->key == SDLK_UP ? "bookmarks -1" : "bookmarks 1");
    } else if (key->key == SDLK_LEFT || key->key == SDLK_RIGHT || key->key == SDLK_HOME || key->key == SDLK_END) {
      address_move(field, key->key == SDLK_RIGHT || key->key == SDLK_END, shift,
          command || key->key == SDLK_HOME || key->key == SDLK_END);
    } else if (key->key == SDLK_BACKSPACE || key->key == SDLK_DELETE) {
      desktop->mark_index = 0;
      address_delete(field, key->key == SDLK_DELETE);
    } else if (key->key == SDLK_RETURN || key->key == SDLK_KP_ENTER) {
      address_blur(desktop);
      send_text("navigate ", field->text);
    }
  } else if (desktop->page_composing) {
    return;
  } else page_key(desktop, key);
}

static void page_click(Desktop *desktop, Uint32 token, float x, float y) {
  address_blur(desktop);
  printf("click %u %.3f %.3f\n", token, (double)x, (double)y);
}

static void page_pointer_button(Desktop *desktop, Uint32 token, const char *phase, float x, float y, Uint8 button) {
  const bool down = SDL_strcmp(phase, "down") == 0;
  if (down) {
    if (desktop->page_button != 0) return;
    desktop->page_button = button;
    address_blur(desktop);
  } else {
    if (desktop->page_button == 0 || (SDL_strcmp(phase, "up") == 0 && button != desktop->page_button)) return;
    button = desktop->page_button;
    desktop->page_button = 0;
  }
  printf("button %u %s %.3f %.3f %d\n", token, phase, (double)x, (double)y, button - SDL_BUTTON_LEFT);
}

static void page_pointer_move(Desktop *desktop, Uint32 token, float x, float y, bool leave) {
  if (token == desktop->presented) {
    desktop->pointer_over_page = !leave;
    if (leave) SDL_SetCursor(desktop->cursors[0]);
  }
  if (!token) {
    desktop->pending_motion = !leave;
    desktop->motion_x = x;
    desktop->motion_y = y;
    return;
  }
  printf("pointer %u %d %.3f %.3f\n", token, leave, (double)x, (double)y);
}

static void pointer_motion(Desktop *desktop, float x, float y) {
  int width, height;
  if (!SDL_GetWindowSize(desktop->window, &width, &height)) return;
  const bool outside = x < 0 || x >= width || y < TOOLBAR_HEIGHT || y >= height;
  if (!outside || desktop->pointer_over_page || desktop->page_button != 0) {
    page_pointer_move(desktop, desktop->presented, x, y - TOOLBAR_HEIGHT, outside);
  }
}

static void pointer_button(Desktop *desktop, bool down, float x, float y, Uint8 button) {
  if (desktop->touch_count != 0 || button < SDL_BUTTON_LEFT || button > SDL_BUTTON_RIGHT) return;
  int width, height;
  if (!SDL_GetWindowSize(desktop->window, &width, &height)) return;
  const bool inside = x >= 0 && x < width && y >= 0 && y < height;
  if (inside && y >= TOOLBAR_HEIGHT) {
    page_pointer_button(desktop, desktop->presented, down ? "down" : "up", x, y - TOOLBAR_HEIGHT, button);
    return;
  }
  if (down) return;
  if (desktop->page_button != 0) {
    page_pointer_button(desktop, desktop->presented, "up", x, y - TOOLBAR_HEIGHT, button);
    return;
  }
  if (!inside || button != SDL_BUTTON_LEFT) return;
  cancel_page_composition(desktop);
  if (x < ADDRESS_LEFT || x >= width - 34) address_blur(desktop);
  if (x < 32) puts("back");
  else if (x < 61) puts("forward");
  else if (x < ADDRESS_LEFT) puts("reload");
  else if (x >= width - 34) puts("new");
  else if (x >= width - 66) puts("bookmarks 0");
  else if (x >= width - 100) puts("bookmark");
  else if (desktop->editing_address && !desktop->mark_index) {
    Address *field = &desktop->draft;
    const size_t column = (size_t)SDL_max(0, (x - ADDRESS_LEFT - 4) / 8);
    field->cursor = field->anchor = field->first + address_offset(field->text + field->first, column);
  } else address_focus(desktop);
}

static void page_touch(Desktop *desktop, Uint32 token, Uint32 phase, float x, float y, float pressure, Uint32 pointer_id) {
  if (phase == TOUCH_DOWN) address_blur(desktop);
  printf("touch %u %s %.3f %.3f %.6f %u\n", token, touch_phases[phase], (double)x, (double)y, (double)pressure, pointer_id);
}

static void apply_touch(Desktop *desktop, Uint32 token, Uint32 phase, SDL_TouchID device,
                        SDL_FingerID finger, float x, float y, float pressure, Uint32 pointer_id) {
  TouchContact *contact = NULL;
  TouchContact *available = NULL;
  for (size_t i = 0; i < SDL_arraysize(desktop->touches); ++i) {
    TouchContact *other = &desktop->touches[i];
    if (other->pointer_id == 0) {
      if (available == NULL) available = other;
    } else if (other->device == device && other->finger == finger) contact = other;
  }
  if (phase == TOUCH_DOWN) {
    int width, height;
    if (contact != NULL || available == NULL || desktop->page_button != 0 || !SDL_GetWindowSize(desktop->window, &width, &height) ||
        x < 0 || x >= width || y < 0 || y >= height) return;
    if (desktop->touch_count != 0) {
      for (size_t i = 0; i < SDL_arraysize(desktop->touches); ++i) desktop->touches[i].toolbar_tap = false;
    }
    contact = available;
    contact->pointer_id = pointer_id == 0 ? 3u + (Uint32)(available - desktop->touches) : pointer_id;
    contact->on_page = y >= TOOLBAR_HEIGHT;
    contact->toolbar_tap = !contact->on_page && desktop->touch_count == 0;
    contact->device = device;
    contact->finger = finger;
    contact->start_x = x;
    contact->start_y = y;
    ++desktop->touch_count;
  } else if (contact == NULL) {
    return;
  }
  if (contact->on_page) page_touch(desktop, token, phase, x, y - TOOLBAR_HEIGHT, pressure, contact->pointer_id);
  else if (SDL_fabsf(x - contact->start_x) > 15.0f || SDL_fabsf(y - contact->start_y) > 15.0f) {
    contact->toolbar_tap = false;
  }
  if (phase == TOUCH_UP || phase == TOUCH_CANCEL) {
    contact->pointer_id = 0;
    --desktop->touch_count;
    if (phase == TOUCH_UP && contact->toolbar_tap && y < TOOLBAR_HEIGHT) {
      pointer_button(desktop, false, x, y, SDL_BUTTON_LEFT);
    }
  }
}

static void finger_event(Desktop *desktop, const SDL_TouchFingerEvent *event) {
  int width, height;
  if ((event->windowID != 0 && event->windowID != SDL_GetWindowID(desktop->window)) ||
      !SDL_GetWindowSize(desktop->window, &width, &height)) return;
  Uint32 phase = TOUCH_CANCEL;
  if (event->type == SDL_EVENT_FINGER_DOWN) phase = TOUCH_DOWN;
  else if (event->type == SDL_EVENT_FINGER_MOTION) phase = TOUCH_MOVE;
  else if (event->type == SDL_EVENT_FINGER_UP) phase = TOUCH_UP;
  apply_touch(desktop, desktop->presented, phase, event->touchID, event->fingerID,
      event->x * width, event->y * height, SDL_clamp(event->pressure, 0.0f, 1.0f), 0);
}

int main(int argc, char **argv) {
  trace_entry("window-main");
  setvbuf(stdout, NULL, _IOLBF, 0);
  const bool parked = argc == 3 && !strcmp(argv[1], "--standby");
  Standby standby = { .listener = -1, .lock = -1 };
  int request = 0;
  if (parked) {
    if (!standby_begin(&standby, argv[2])) {
      standby_finish(&standby);
      return 0;
    }
    if (standby.level == STANDBY_LIGHT) {
      request = standby_wait(&standby);
      standby_finish(&standby);
      if (request <= 0) return 0;
    }
  }
  const bool hidden = parked && standby.level > STANDBY_LIGHT;
  const bool initial_home_requested = argc == 3 && !strcmp(argv[2], "--home");
  Desktop desktop = { .started = SDL_GetTicksNS() };
  const char *trace = SDL_getenv("SHIA_RENDER_TRACE");
  const char *journey = SDL_getenv("SHIA_NATIVE_JOURNEY");
  Receiver receiver = { .trace_video = trace != NULL && SDL_strcmp(trace, "1") == 0,
    .journey = journey != NULL && SDL_strcmp(journey, "1") == 0 };
  if (parked) {
    receiver.trace_video = (request & 2) != 0;
    if (receiver.trace_video) setenv("SHIA_RENDER_TRACE", "1", 1);
    trace_entry("window-wake");
  }
  desktop.trace_start = receiver.trace_video;
  const char *pointer_source = receiver.journey ? SDL_getenv("SHIA_NATIVE_JOURNEY_POINTER_SOURCE") : NULL;
  const bool replay_pointer = pointer_source != NULL && SDL_strcmp(pointer_source, "replay") == 0;
  int initial_width = 960;
  int initial_height = 720;
  const char *size = receiver.journey ? SDL_getenv("SHIA_NATIVE_JOURNEY_SIZE") : NULL;
  int requested_width, requested_height;
  char trailing;
  if (size != NULL && SDL_sscanf(size, "%dx%d%c", &requested_width, &requested_height, &trailing) == 2
      && requested_width >= 320 && requested_width <= 4096 && requested_height >= 200 && requested_height <= 4058) {
    initial_width = requested_width;
    initial_height = requested_height + TOOLBAR_HEIGHT;
  }
  const char *floating = receiver.journey ? SDL_getenv("SHIA_NATIVE_JOURNEY_FLOATING") : NULL;
  const bool keep_visible = floating != NULL && SDL_strcmp(floating, "1") == 0;
  const SDL_WindowFlags flags = (hidden ? SDL_WINDOW_HIDDEN : 0) | SDL_WINDOW_RESIZABLE | SDL_WINDOW_HIGH_PIXEL_DENSITY
    | (keep_visible ? SDL_WINDOW_ALWAYS_ON_TOP : 0);
  SDL_SetHint(SDL_HINT_TOUCH_MOUSE_EVENTS, "0");
#ifdef __APPLE__
  if (hidden) SDL_SetHint(SDL_HINT_MAC_BACKGROUND_APP, "1");
#endif
  if (!SDL_Init(SDL_INIT_VIDEO)) {
    if (hidden) standby_finish(&standby);
    fprintf(stderr, "Shia video: %s\n", SDL_GetError());
    return 1;
  }
  if (!SDL_CreateWindowAndRenderer("Shia", initial_width, initial_height, flags, &desktop.window, &desktop.renderer)) {
    desktop.window = SDL_CreateWindow("Shia", initial_width, initial_height, flags);
    if (desktop.window) desktop.renderer = SDL_CreateRenderer(desktop.window, "software");
  }
  if (!desktop.window) {
    if (hidden) standby_finish(&standby);
    fprintf(stderr, "Shia window: %s\n", SDL_GetError());
    SDL_Quit();
    return 1;
  }
#ifdef __APPLE__
  if (keep_visible) shia_configure_floating_journey_window(desktop.window);
#endif
  if (hidden) {
    if (standby.level == STANDBY_TEXTURE && !display_home(&desktop, home_frame(desktop.window, NULL), 0))
      standby.level = STANDBY_WINDOW;
    request = standby_wait(&standby);
    standby_finish(&standby);
    if (request <= 0) {
      release_textures(&desktop);
      if (desktop.renderer) SDL_DestroyRenderer(desktop.renderer);
      SDL_DestroyWindow(desktop.window);
      SDL_Quit();
      return 0;
    }
    desktop.started = SDL_GetTicksNS();
    receiver.trace_video = desktop.trace_start = (request & 2) != 0;
    if (receiver.trace_video) setenv("SHIA_RENDER_TRACE", "1", 1);
    trace_entry("window-wake");
    if (desktop.home && (!(request & 1) || home_frame(desktop.window, NULL) != desktop.home)) {
      release_scene(&desktop);
      release_textures(&desktop);
    }
    SDL_FlushEvents(SDL_EVENT_FIRST, SDL_EVENT_LAST);
    if (!SDL_ShowWindow(desktop.window)) return 1;
#ifdef __APPLE__
    shia_activate_window(desktop.window);
#endif
    SDL_PumpEvents();
  }
  if (!desktop.renderer) defer_renderer(&desktop);
  const char *renderer_name = desktop.renderer ? renderer_label(desktop.renderer) : "unavailable";
  if (!SDL_GetHint(SDL_HINT_RENDER_DRIVER)) {
    for (int i = 0; i < SDL_GetNumRenderDrivers(); ++i) {
      const char *driver = SDL_GetRenderDriver(i);
      if (!driver || !SDL_strcmp(driver, "software") || SDL_strlen(driver) >= sizeof desktop.preferred_renderer) continue;
      SDL_strlcpy(desktop.preferred_renderer, driver, sizeof desktop.preferred_renderer);
      break;
    }
  }
  if (desktop.renderer) schedule_acceleration(&desktop);
  if (receiver.trace_video) printf("window-renderer %s\n", renderer_name);
#ifdef SHIA_COMPILED_HOME
  printf("home-program 1\n");
  if (!desktop.home && (initial_home_requested || (request & 1))) display_home(&desktop, home_frame(desktop.window, NULL), 0);
#endif
  send_viewport(desktop.window);
  const bool initial_draw = draw(&desktop, 0);
  SDL_SetWindowMinimumSize(desktop.window, 320, 238);
  SDL_SetWindowMaximumSize(desktop.window, 4096, 4096);
  desktop.cursors[0] = SDL_GetDefaultCursor();
  SDL_StartTextInput(desktop.window);
#ifdef __APPLE__
  SDL_SetAtomicInt(&metal_frame_size, desktop.renderer && !SDL_strcmp(renderer_label(desktop.renderer), "metal") ? -1 : 0);
#endif
  receiver.event = SDL_RegisterEvents(2);
  SDL_Thread *worker = receiver.event == 0 ? NULL : SDL_CreateThread(receive_packets, "Shia window input", &receiver);
  if (worker == NULL) {
    fprintf(stderr, "Shia window transport: %s\n", SDL_GetError());
    SDL_Quit();
    return 1;
  }
  SDL_Thread *audio_worker = parked || (argc >= 2 && SDL_strcmp(argv[1], "--audio-pipe") == 0)
    ? SDL_CreateThread(receive_audio, "Shia window audio", &receiver) : NULL;
  void *mouse_monitor = NULL;
#ifdef __APPLE__
  if (!replay_pointer) mouse_monitor = shia_observe_mouse_button(desktop.window, receiver.event + 1);
#endif
  bool running = initial_draw;
  int result = initial_draw ? 0 : 1;
  SDL_Event event;
  if (running) {
    const Uint64 tick = SDL_GetTicksNS();
    if (desktop.trace_start) trace_entry("input-clock");
    if (desktop.trace_start) fprintf(stderr, "[shia-desktop] {\"event\":\"native-ready\",\"nativeNs\":%llu}\n",
      (unsigned long long)(tick - desktop.started));
    printf("window-input-ready %llu %llu mapped-v2\n", (unsigned long long)tick, (unsigned long long)(tick - desktop.started));
  }
  while (running && next_event(&desktop, &event)) {
    Uint32 capture_token = 0;
    if (event.type == receiver.event) {
      Packet *packet = event.user.data1;
      if (packet == NULL) break;
      if (packet->kind == PACKET_RETAIN) {
        if (!packet->token) discard_spare(&desktop);
        else desktop.retain_token = packet->token;
        release_packet(packet);
        continue;
      }
      if (packet->kind == PACKET_LOCATION) {
        const char *title = (const char *)packet->bytes;
        const size_t offset = SDL_strlen(title) + 1;
        SDL_SetWindowTitle(desktop.window, title);
        if (offset <= packet->length) SDL_utf8strlcpy(desktop.address, title + offset, sizeof desktop.address);
        desktop.bookmarked = packet->width != 0;
        desktop.error[0] = 0;
      } else if (packet->kind == PACKET_BOOKMARK) {
        address_focus(&desktop);
        address_select(&desktop.draft, (const char *)packet->bytes);
        desktop.mark_index = packet->width;
        desktop.mark_count = packet->height;
      } else if (packet->kind == PACKET_ERROR) {
        SDL_strlcpy(desktop.error, (const char *)packet->bytes, sizeof desktop.error);
      } else if (packet->kind == PACKET_INPUT_AREA) {
        Uint32 coordinates[4];
        SDL_memcpy(coordinates, packet->bytes, sizeof coordinates);
        const SDL_Rect area = {
          (int)SDL_Swap32LE(coordinates[0]), (int)SDL_Swap32LE(coordinates[1]) + TOOLBAR_HEIGHT,
          (int)SDL_Swap32LE(coordinates[2]), (int)SDL_Swap32LE(coordinates[3]),
        };
        desktop.page_input = area;
        if (!desktop.editing_address) SDL_SetTextInputArea(desktop.window, &area, 0);
        release_packet(packet);
        continue;
      } else if (packet->kind == PACKET_JOURNEY_CLICK) {
        page_click(&desktop, packet->token, read_float(packet->bytes), read_float(packet->bytes + 4));
      } else if (packet->kind == PACKET_JOURNEY_BUTTON) {
        const char *phases[] = {"down", "up", "cancel"};
        const Uint8 phase = packet->bytes[8];
        if (packet->token == desktop.presented && phase < SDL_arraysize(phases)) {
          page_pointer_button(&desktop, packet->token, phases[phase], read_float(packet->bytes), read_float(packet->bytes + 4),
              (Uint8)(packet->width + SDL_BUTTON_LEFT));
        } else printf("journey-button-rejected %u %u\n", packet->token, desktop.presented);
      } else if (packet->kind == PACKET_JOURNEY_TOUCH) {
        if (replay_pointer && packet->token == desktop.presented) {
          const Uint32 id = packet->height == 0 ? 3 : packet->height;
          apply_touch(&desktop, packet->token, packet->width, 1, id, read_float(packet->bytes),
              read_float(packet->bytes + 4) + TOOLBAR_HEIGHT, read_float(packet->bytes + 8), id);
        } else printf("journey-touch-rejected %u %u\n", packet->token, desktop.presented);
      } else if (packet->kind == PACKET_CLIPBOARD) {
        bool stored;
        if (replay_pointer) {
          char *text = SDL_strdup((const char *)packet->bytes);
          stored = text != NULL;
          if (stored) {
            SDL_free(desktop.journey_clipboard);
            desktop.journey_clipboard = text;
          }
        } else stored = SDL_SetClipboardText((const char *)packet->bytes);
        printf("clipboard-written %u %d\n", packet->token, stored);
        release_packet(packet);
        continue;
      } else if (packet->kind == PACKET_JOURNEY_CLIPBOARD) {
        if (replay_pointer && packet->token == desktop.presented && packet->width <= 3 && packet->height <= 15) {
          const char *text = packet->width == 1 ? desktop.journey_clipboard : packet->width == 2 ? (const char *)packet->bytes : NULL;
          const char *command = packet->width == 0 ? "copy" : packet->width == 3 ? "cut" : "paste";
          page_clipboard(&desktop, command, packet->height, text);
        } else printf("journey-clipboard-rejected %u %u\n", packet->token, desktop.presented);
      } else if (packet->kind == PACKET_JOURNEY_POINTER) {
        page_pointer_move(&desktop, packet->token, read_float(packet->bytes), read_float(packet->bytes + 4), packet->bytes[8] != 0);
        release_packet(packet);
        continue;
      } else if (packet->kind == PACKET_CURSOR) {
        if (desktop.pointer_over_page && packet->bytes[0] < SDL_arraysize(desktop.cursors)) {
          const Uint8 index = packet->bytes[0];
          if (index && !desktop.cursors[index]) {
            desktop.cursors[index] = SDL_CreateSystemCursor(index == 1 ? SDL_SYSTEM_CURSOR_POINTER : SDL_SYSTEM_CURSOR_TEXT);
          }
          SDL_Cursor *cursor = desktop.cursors[index];
          SDL_SetCursor(cursor != NULL ? cursor : desktop.cursors[0]);
        }
        release_packet(packet);
        continue;
      } else if (packet->kind == PACKET_RECOVER) {
        if (!packet->token && can_draw_window(&desktop)) {
          if (desktop.retry_display || !desktop.renderer) running = recover_renderer(&desktop, true);
          else if (!desktop.awaiting_resume && !desktop.restored_token) {
            if (desktop.presented && desktop.presented == desktop.surface_token && scene_matches_window(&desktop)) {
              printf("renderer-restored %u %u %s %u\n", desktop.surface_token, desktop.video_token,
                renderer_label(desktop.renderer), desktop.recoveries);
            } else reset_scene(&desktop);
          }
          if (!running) result = 1;
        } else if (packet->token && can_draw_window(&desktop) && (packet->token == desktop.last_frame ||
            (packet->token == desktop.presented && desktop.presented == desktop.surface_token &&
             desktop.video_presented && desktop.video_presented == desktop.last_frame))) {
          if (desktop.renderer && (desktop.surface || desktop.store) && !desktop.awaiting_resume && !desktop.restored_token &&
              desktop.presented && desktop.presented == desktop.surface_token &&
              desktop.video_presented == desktop.video_token && desktop.surface_presented_at &&
              (packet->token == desktop.presented || packet->token == desktop.video_presented)) {
            printf("presented %u %llu\n", desktop.presented, (unsigned long long)desktop.surface_presented_at);
            if (desktop.video_presented && desktop.video_presented_at)
              printf("video-presented %u %u %llu\n", desktop.presented, desktop.video_presented,
                  (unsigned long long)desktop.video_presented_at);
          } else {
            running = recover_renderer(&desktop, true);
            if (!running) result = 1;
          }
        }
      } else if (packet->kind == PACKET_JOURNEY_RESIZE) {
        if (!replay_pointer || packet->token != desktop.presented ||
            !SDL_SetWindowSize(desktop.window, packet->width, packet->height + TOOLBAR_HEIGHT)) {
          printf("journey-resize-rejected %u %u\n", packet->token, desktop.presented);
        }
      } else if (packet->kind == PACKET_JOURNEY_RESET && packet->width == 3) {
        if (replay_pointer && packet->token == desktop.presented) desktop.interrupt_upload = true;
        else printf("journey-reset-rejected %u %u\n", packet->token, desktop.presented);
      } else if (packet->kind == PACKET_JOURNEY_RESET) {
        SDL_Event reset = { .type = packet->width == 0 ? SDL_EVENT_RENDER_TARGETS_RESET :
          packet->width == 1 ? SDL_EVENT_RENDER_DEVICE_RESET : SDL_EVENT_RENDER_DEVICE_LOST };
        if (!replay_pointer || packet->token != desktop.presented || !SDL_PushEvent(&reset)) {
          printf("journey-reset-rejected %u %u\n", packet->token, desktop.presented);
        }
      } else if (packet->kind == PACKET_JOURNEY_CAPTURE) {
        capture_token = packet->token;
      } else if (packet->kind == PACKET_JOURNEY_VISIBILITY) {
        const bool applied = replay_pointer && packet->token == desktop.presented &&
          (packet->width == 0 ? SDL_HideWindow(desktop.window) : SDL_ShowWindow(desktop.window));
        if (!applied) printf("journey-visibility-rejected %u %u\n", packet->token, desktop.presented);
      } else if (packet->kind == PACKET_JOURNEY_KEY) {
        const SDL_Keycode keys[] = {SDLK_RETURN, SDLK_KP_ENTER, SDLK_TAB, SDLK_UP, SDLK_DOWN, SDLK_HOME, SDLK_END,
                                    SDLK_BACKSPACE, SDLK_LEFT, SDLK_RIGHT, SDLK_DELETE, SDLK_Z, SDLK_Y, SDLK_A,
                                    SDLK_PAGEUP, SDLK_PAGEDOWN, SDLK_SPACE};
        const Uint8 index = packet->bytes[0];
        if (packet->token != desktop.presented || index >= SDL_arraysize(keys)) {
          printf("journey-key-rejected %u %u\n", packet->token, desktop.presented);
        } else {
          const Uint32 flags = packet->width;
          const SDL_Keymod modifiers = (flags & 1u ? SDL_KMOD_LCTRL : 0) | (flags & 2u ? SDL_KMOD_LGUI : 0)
            | (flags & 4u ? SDL_KMOD_LSHIFT : 0) | (flags & 8u ? SDL_KMOD_LALT : 0);
          SDL_KeyboardEvent key = {.key = keys[index], .mod = modifiers, .down = true};
          keydown(&desktop, &key);
          key.down = false;
          page_key(&desktop, &key);
        }
      } else if (!can_draw_window(&desktop) || !desktop.renderer || !packet->token || (desktop.last_frame &&
                 (packet->token == desktop.last_frame || packet->token - desktop.last_frame >= 0x80000000u))) {
        if (packet->kind == PACKET_VIDEO_FRAME) {
          printf("video-frame-skipped %u %u\n", read_u32(packet->bytes), packet->token);
        } else printf("surface-skipped %u\n", packet->token);
        release_packet(packet);
        continue;
      } else if (packet->kind == PACKET_RECALL) {
        if (!recall_surface(&desktop, packet)) {
          printf("texture-miss %u\n", packet->token);
          release_packet(packet);
          continue;
        }
      } else if (packet->kind == PACKET_HOME) {
        retain_surface(&desktop);
        const HomeFrame *frame = home_frame(desktop.window, packet->bytes);
        if (!frame || frame->width != (int)packet->width || frame->height != (int)packet->height ||
            !display_home(&desktop, frame, packet->token)) {
          printf("home-miss %u\n", packet->token);
          release_packet(packet);
          continue;
        }
      } else {
        const Uint64 handled_at = packet->received_at != 0 ? SDL_GetTicksNS() : 0;
        if (packet->kind == PACKET_SURFACE || packet->kind == PACKET_VIDEO_SCENE) retain_surface(&desktop);
        const Uint32 previous_video = desktop.video_token;
        if (!upload_frame(&desktop, packet)) {
          running = false;
          result = 1;
        } else {
          const bool accepted = packet->kind == PACKET_VIDEO_FRAME ?
              packet->token == desktop.video_token && read_u32(packet->bytes) == desktop.surface_token :
              packet->token == desktop.surface_token;
          if (!accepted) {
            release_packet(packet);
            continue;
          }
          desktop.last_frame = packet->kind == PACKET_VIDEO_SCENE && read_u32(packet->bytes) != 0 ?
              desktop.video_token : packet->token;
          const bool recovered = desktop.restored_token == desktop.surface_token;
          save_scene(&desktop, packet);
          if (recovered) desktop.restored_token = desktop.surface_token;
        }
        if (desktop.video_token && desktop.video_token != previous_video) {
          desktop.video_read_at = packet->read_at;
          desktop.video_received_at = packet->received_at;
          desktop.video_handled_at = handled_at;
        }
      }
      release_packet(packet);
    } else if (event.type == receiver.event + 1) {
      pointer_button(&desktop, event.button.down, event.button.x, event.button.y, event.button.button);
    } else {
      switch (event.type) {
        case SDL_EVENT_QUIT:
        case SDL_EVENT_WINDOW_CLOSE_REQUESTED:
          printf("window-exit-request %s\n", event.type == SDL_EVENT_QUIT ? "quit" : "close");
          running = false;
          break;
        case SDL_EVENT_RENDER_TARGETS_RESET:
        case SDL_EVENT_RENDER_DEVICE_RESET:
        case SDL_EVENT_RENDER_DEVICE_LOST:
          running = recover_renderer(&desktop, event.type == SDL_EVENT_RENDER_DEVICE_LOST);
          if (!running) result = 1;
          break;
        case SDL_EVENT_WINDOW_RESIZED:
        case SDL_EVENT_WINDOW_PIXEL_SIZE_CHANGED:
        case SDL_EVENT_WINDOW_DISPLAY_SCALE_CHANGED:
          desktop.pending_motion = false;
          discard_spare(&desktop);
          if (desktop.home && !desktop.surface_token && home_frame(desktop.window, NULL) != desktop.home) {
            release_scene(&desktop);
            release_textures(&desktop);
          }
          send_viewport(desktop.window);
          break;
        case SDL_EVENT_MOUSE_BUTTON_DOWN:
        case SDL_EVENT_MOUSE_BUTTON_UP:
          if (!replay_pointer && mouse_monitor == NULL) {
            pointer_button(&desktop, event.button.down, event.button.x, event.button.y, event.button.button);
          }
          break;
        case SDL_EVENT_MOUSE_MOTION:
          if (!replay_pointer) pointer_motion(&desktop, event.motion.x, event.motion.y);
          continue;
        case SDL_EVENT_FINGER_DOWN:
        case SDL_EVENT_FINGER_MOTION:
        case SDL_EVENT_FINGER_UP:
        case SDL_EVENT_FINGER_CANCELED:
          if (!replay_pointer) finger_event(&desktop, &event.tfinger);
          if (event.type != SDL_EVENT_FINGER_UP) continue;
          break;
        case SDL_EVENT_WINDOW_MOUSE_LEAVE:
          if (!replay_pointer && desktop.pointer_over_page) page_pointer_move(&desktop, desktop.presented, -1, -1, true);
          continue;
        case SDL_EVENT_MOUSE_WHEEL: {
          if (replay_pointer) continue;
          int width, height;
          const float x = event.wheel.mouse_x;
          const float y = event.wheel.mouse_y;
          if (!SDL_GetWindowSize(desktop.window, &width, &height) ||
              x < 0 || x >= width || y < TOOLBAR_HEIGHT || y >= height) continue;
          const double scale = event.wheel.direction == SDL_MOUSEWHEEL_FLIPPED ? 36 : -36;
          const SDL_Keymod keys = SDL_GetModState();
          const unsigned modifiers = (keys & SDL_KMOD_CTRL ? 1u : 0u) | (keys & SDL_KMOD_GUI ? 2u : 0u) |
            (keys & SDL_KMOD_SHIFT ? 4u : 0u) | (keys & SDL_KMOD_ALT ? 8u : 0u);
          printf("wheel %u %.3f %.3f %.3f %.3f %u\n", desktop.presented, (double)x, (double)y - TOOLBAR_HEIGHT,
            scale * event.wheel.x, scale * event.wheel.y, modifiers);
          continue;
        }
        case SDL_EVENT_TEXT_EDITING:
          if (!desktop.content_drawn && !desktop.editing_address && event.edit.text[0]) address_focus(&desktop);
          edit_composition(&desktop, &event.edit);
          break;
        case SDL_EVENT_TEXT_INPUT:
          if (!desktop.content_drawn && !desktop.editing_address && event.text.text[0]) address_focus(&desktop);
          input_text(&desktop, event.text.text);
          break;
        case SDL_EVENT_KEY_DOWN:
          keydown(&desktop, &event.key);
          break;
        case SDL_EVENT_KEY_UP:
          page_key(&desktop, &event.key);
          continue;
        case SDL_EVENT_WINDOW_FOCUS_LOST:
          cancel_page_composition(&desktop);
          if (!replay_pointer) page_pointer_button(&desktop, desktop.presented, "cancel", -1, -1, SDL_BUTTON_LEFT);
          if (!replay_pointer && desktop.touch_count != 0) {
            for (size_t i = 0; i < SDL_arraysize(desktop.touches); ++i) {
              const TouchContact *contact = &desktop.touches[i];
              if (contact->pointer_id != 0) {
                apply_touch(&desktop, desktop.presented, TOUCH_CANCEL, contact->device, contact->finger, -1, -1, 0, 0);
              }
            }
          }
          desktop.page_keys = 0;
          break;
        case SDL_EVENT_WINDOW_EXPOSED:
        case SDL_EVENT_WINDOW_HIDDEN:
        case SDL_EVENT_WINDOW_MINIMIZED:
        case SDL_EVENT_WINDOW_OCCLUDED:
        case SDL_EVENT_WINDOW_RESTORED:
        case SDL_EVENT_WINDOW_SHOWN:
          break;
        default:
          continue;
      }
    }
    if (running && !draw(&desktop, capture_token)) {
      fprintf(stderr, "Shia renderer recovery failed: %s\n", SDL_GetError());
      result = 1;
      running = false;
    }
  }
  SDL_SetAtomicInt(&receiver.stopping, 1);
  if (audio_worker != NULL) SDL_WaitThread(audio_worker, NULL);
  SDL_WaitThread(worker, NULL);
#ifdef __APPLE__
  shia_stop_observing_mouse(mouse_monitor);
  SDL_DestroyTexture(desktop.address_texture);
#endif
  while (SDL_PeepEvents(&event, 1, SDL_GETEVENT, receiver.event, receiver.event) > 0) {
    release_packet(event.user.data1);
  }
  release_scene(&desktop);
  discard_spare(&desktop);
  SDL_DestroyTexture(desktop.video);
  SDL_free(desktop.journey_clipboard);
  SDL_DestroyTexture(desktop.surface);
  SDL_SetCursor(desktop.cursors[0]);
  if (desktop.cursors[1]) SDL_DestroyCursor(desktop.cursors[1]);
  if (desktop.cursors[2]) SDL_DestroyCursor(desktop.cursors[2]);
  if (desktop.renderer) SDL_DestroyRenderer(desktop.renderer);
  SDL_DestroyWindow(desktop.window);
  SDL_Quit();
  printf("window-result %d\n", result);
  return result;
}
