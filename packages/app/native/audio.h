#ifndef SHIA_WINDOW_AUDIO_H
#define SHIA_WINDOW_AUDIO_H

#include <SDL3/SDL.h>

enum {
  PACKET_AUDIO_CONFIGURE = 5,
  PACKET_AUDIO_PCM = 6,
  PACKET_AUDIO_REMOVE = 7,
  PACKET_AUDIO_POLL = 8,
  PACKET_AUDIO_FINISH = 21
};

typedef struct ShiaAudio ShiaAudio;

ShiaAudio *shia_audio_create(void);
void shia_audio_destroy(ShiaAudio *audio);
bool shia_audio_packet_valid(Uint32 kind, Uint32 length);
void shia_audio_receive(ShiaAudio *audio, Uint32 kind, Uint32 id, Uint32 rate, Uint32 channels, Uint8 *bytes, Uint32 length);

#endif
