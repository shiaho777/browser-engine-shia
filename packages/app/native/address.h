#pragma once

#include <SDL3/SDL.h>

enum { ADDRESS_LIMIT = 8192 };

typedef struct {
  char text[ADDRESS_LIMIT + 1];
  size_t cursor;
  size_t anchor;
  size_t first;
  bool composing;
} Address;

static void address_select(Address *field, const char *value) {
  field->cursor = SDL_utf8strlcpy(field->text, value, sizeof field->text);
  field->anchor = field->first = 0;
  field->composing = false;
}

static void address_replace(Address *field, const char *value) {
  const size_t left = SDL_min(field->cursor, field->anchor);
  const size_t right = SDL_max(field->cursor, field->anchor);
  const size_t tail = SDL_strlen(field->text + right);
  char inserted[ADDRESS_LIMIT + 1];
  size_t length = 0;
  while (*value && length < ADDRESS_LIMIT - left - tail) {
    const char *start = value;
    const Uint32 c = SDL_StepUTF8(&value, NULL);
    if (c < 32 || c == 127) continue;
    const size_t bytes = (size_t)(value - start);
    if (bytes > ADDRESS_LIMIT - left - tail - length) break;
    SDL_memcpy(inserted + length, start, bytes);
    length += bytes;
  }
  SDL_memmove(field->text + left + length, field->text + right, tail + 1);
  SDL_memcpy(field->text + left, inserted, length);
  field->cursor = field->anchor = left + length;
  field->first = SDL_min(field->first, left);
}

static void address_move(Address *field, bool forward, bool extend, bool end) {
  const char *position = field->text + field->cursor;
  if (end) field->cursor = forward ? SDL_strlen(field->text) : 0;
  else if (!extend && field->cursor != field->anchor) {
    field->cursor = forward ? SDL_max(field->cursor, field->anchor) : SDL_min(field->cursor, field->anchor);
  } else {
    if (forward && *position) SDL_StepUTF8(&position, NULL);
    if (!forward && field->cursor) SDL_StepBackUTF8(field->text, &position);
    field->cursor = (size_t)(position - field->text);
  }
  if (!extend) field->anchor = field->cursor;
}

static void address_delete(Address *field, bool forward) {
  if (field->cursor == field->anchor) address_move(field, forward, true, false);
  address_replace(field, "");
}

static void address_copy(Address *field, bool cut) {
  if (field->anchor == field->cursor) return;
  const size_t left = SDL_min(field->cursor, field->anchor);
  const size_t right = SDL_max(field->cursor, field->anchor);
  const char saved = field->text[right];
  field->text[right] = 0;
  const bool copied = SDL_SetClipboardText(field->text + left);
  field->text[right] = saved;
  if (copied && cut) address_replace(field, "");
}

static size_t address_offset(const char *text, size_t columns) {
  const char *position = text;
  while (columns && *position) {
    SDL_StepUTF8(&position, NULL);
    --columns;
  }
  return (size_t)(position - text);
}
