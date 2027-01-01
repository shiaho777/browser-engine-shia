#include "audio.h"

#include <math.h>
#include <stdatomic.h>
#include <stdio.h>
#ifdef SDL_PLATFORM_MACOS
#include <CoreAudio/CoreAudio.h>
#endif

typedef struct AudioTrack {
  struct AudioTrack *next;
  SDL_AudioStream *stream;
  Uint32 id;
  Uint32 stride;
  Uint64 submitted;
  Uint64 short_reads;
  Uint64 last_mix_time;
  bool bound;
  bool finishing;
} AudioTrack;

struct ShiaAudio {
  SDL_AudioDeviceID device;
  SDL_AudioSpec spec;
  AudioTrack *tracks;
  bool running;
  atomic_uint_fast64_t blocks;
  atomic_uint frames;
  atomic_uint peak;
  atomic_uint max_interval_us;
  atomic_uint_fast64_t last_mix_time;
};

static void update_max(atomic_uint *value, unsigned candidate) {
  unsigned previous = atomic_load_explicit(value, memory_order_relaxed);
  while (previous < candidate
      && !atomic_compare_exchange_weak_explicit(value, &previous, candidate, memory_order_relaxed, memory_order_relaxed)) {}
}

static void SDLCALL inspect_mix(void *data, const SDL_AudioSpec *spec, float *buffer, int length) {
  ShiaAudio *audio = data;
  const Uint64 now = SDL_GetTicksNS();
  const Uint64 previous = atomic_exchange_explicit(&audio->last_mix_time, now, memory_order_relaxed);
  if (previous != 0) {
    const Uint64 interval = (now - previous) / 1000;
    update_max(&audio->max_interval_us, (unsigned)SDL_min(interval, SDL_MAX_UINT32));
  }
  audio->last_mix_time = now;
  const int samples = length / (int)sizeof(float);
  float peak = 0;
  for (int i = 0; i < samples; i++) {
    const float magnitude = fabsf(buffer[i]);
    if (magnitude > peak) peak = magnitude;
  }
  atomic_fetch_add_explicit(&audio->frames, (unsigned)(samples / spec->channels), memory_order_relaxed);
  update_max(&audio->peak, (unsigned)(SDL_min(peak, 1.0f) * 1000000.0f));
  const Uint64 counts = 1 + (peak > 0.000001f ? (Uint64)1 << 32 : 0);
  atomic_fetch_add_explicit(&audio->blocks, counts, memory_order_relaxed);
}

static void SDLCALL inspect_request(void *data, SDL_AudioStream *stream, int additional, int total) {
  (void)stream;
  AudioTrack *track = data;
  if (total > 0) track->last_mix_time = SDL_GetTicksNS();
  if (additional > 0 && !track->finishing) track->short_reads++;
}

static void report_error(Uint32 id) {
  printf("audio-error %u %s\n", (unsigned)id, SDL_GetError());
}

static Uint32 output_queue_frames(const char *driver, int rate, int period) {
  if (driver == NULL || SDL_strcmp(driver, "coreaudio") != 0 || rate <= 0 || period <= 0) return 0;
  const Uint64 period_units = (Uint64)period * 1000;
  const Uint64 minimum_units = (Uint64)rate * 15;
  const Uint32 buffers = period_units < minimum_units ? (Uint32)((minimum_units + period_units - 1) / period_units) * 2 : 3;
  return buffers * (Uint32)period;
}

#ifdef SDL_PLATFORM_MACOS
static bool read_audio_property(AudioObjectID object, AudioObjectPropertySelector selector,
    AudioObjectPropertyScope scope, void *data, UInt32 size) {
  const AudioObjectPropertyAddress address = { selector, scope, kAudioObjectPropertyElementMain };
  return AudioObjectGetPropertyData(object, &address, 0, NULL, &size, data) == noErr;
}

static double coreaudio_output_latency(void) {
  AudioDeviceID device = kAudioObjectUnknown;
  Float64 rate = 0;
  if (!read_audio_property(kAudioObjectSystemObject, kAudioHardwarePropertyDefaultOutputDevice,
      kAudioObjectPropertyScopeGlobal, &device, sizeof device) || device == kAudioObjectUnknown ||
      !read_audio_property(device, kAudioDevicePropertyNominalSampleRate,
        kAudioObjectPropertyScopeGlobal, &rate, sizeof rate) || !(rate > 0)) return 0;

  UInt32 device_frames = 0;
  (void)read_audio_property(device, kAudioDevicePropertyLatency, kAudioObjectPropertyScopeOutput,
    &device_frames, sizeof device_frames);
  const AudioObjectPropertyAddress output_streams = {
    kAudioDevicePropertyStreams, kAudioObjectPropertyScopeOutput, kAudioObjectPropertyElementMain
  };
  UInt32 stream_bytes = 0;
  UInt32 stream_frames = 0;
  if (AudioObjectGetPropertyDataSize(device, &output_streams, 0, NULL, &stream_bytes) == noErr && stream_bytes > 0) {
    AudioStreamID *streams = SDL_malloc(stream_bytes);
    if (streams != NULL && AudioObjectGetPropertyData(device, &output_streams, 0, NULL, &stream_bytes, streams) == noErr) {
      for (UInt32 index = 0; index < stream_bytes / sizeof *streams; ++index) {
        UInt32 frames = 0;
        if (read_audio_property(streams[index], kAudioStreamPropertyLatency, kAudioObjectPropertyScopeGlobal, &frames, sizeof frames)) {
          stream_frames = SDL_max(stream_frames, frames);
        }
      }
    }
    SDL_free(streams);
  }
  return ((double)device_frames + stream_frames) / rate;
}
#endif

static void open_device(ShiaAudio *audio) {
  const Uint64 start = SDL_GetTicksNS();
  int period = 0;
  const bool initialized = SDL_WasInit(SDL_INIT_AUDIO) != 0 || SDL_InitSubSystem(SDL_INIT_AUDIO);
  const Uint64 detected = SDL_GetTicksNS();
  if (initialized) {
    audio->device = SDL_OpenAudioDevice(SDL_AUDIO_DEVICE_DEFAULT_PLAYBACK, NULL);
  }
  if (audio->device == 0 || !SDL_PauseAudioDevice(audio->device)
      || !SDL_GetAudioDeviceFormat(audio->device, &audio->spec, &period)
      || !SDL_SetAudioPostmixCallback(audio->device, inspect_mix, audio)) {
    report_error(0);
    if (audio->device != 0) SDL_CloseAudioDevice(audio->device);
    audio->device = 0;
    return;
  }
  const Uint64 ready = SDL_GetTicksNS();
  const char *name = SDL_GetAudioDeviceName(audio->device);
  const char *driver = SDL_GetCurrentAudioDriver();
  const Uint32 queue_frames = output_queue_frames(driver, audio->spec.freq, period);
  printf("audio-queue-depth %u %d\n", queue_frames, audio->spec.freq);
#ifdef SDL_PLATFORM_MACOS
  printf("audio-device-latency %.9f\n", queue_frames == 0 ? 0 : coreaudio_output_latency());
#endif
  printf("audio-device %s %d %d %d %llu %llu %s\n", driver == NULL ? "unknown" : driver, audio->spec.freq, audio->spec.channels,
    period, (unsigned long long)((detected - start) / 1000), (unsigned long long)((ready - detected) / 1000),
    name == NULL ? "" : name);
}

static AudioTrack **find_track(ShiaAudio *audio, Uint32 id) {
  AudioTrack **link = &audio->tracks;
  while (*link != NULL && (*link)->id != id) link = &(*link)->next;
  return link;
}

static void remove_track(AudioTrack **link) {
  AudioTrack *track = *link;
  if (track == NULL) return;
  *link = track->next;
  SDL_DestroyAudioStream(track->stream);
  SDL_free(track);
}

static void configure(ShiaAudio *audio, Uint32 id, Uint32 sample_rate, Uint32 channels, const Uint8 *data) {
  const Uint32 stride = channels * sizeof(float);
  Uint32 bits[2];
  SDL_memcpy(bits, data, sizeof bits);
  bits[0] = SDL_Swap32LE(bits[0]);
  bits[1] = SDL_Swap32LE(bits[1]);
  float values[2];
  SDL_memcpy(values, bits, sizeof values);
  if (id == 0 || sample_rate == 0 || sample_rate > 384000 || channels == 0 || channels > 8
      || !(values[0] >= 0.01f && values[0] <= 100.0f) || !(values[1] >= 0 && values[1] <= 1)) return;
  if (audio->device == 0) return;
  AudioTrack **link = find_track(audio, id);
  AudioTrack *track = *link;
  if (track == NULL) {
    track = SDL_calloc(1, sizeof *track);
    if (track == NULL) {
      report_error(id);
      return;
    }
    const SDL_AudioSpec source = { .format = SDL_AUDIO_F32LE, .channels = (int)channels, .freq = (int)sample_rate };
    track->id = id;
    track->stride = stride;
    track->stream = SDL_CreateAudioStream(&source, &audio->spec);
    *link = track;
  }
  if (track->stream == NULL || !SDL_SetAudioStreamGain(track->stream, values[1])
      || !SDL_SetAudioStreamFrequencyRatio(track->stream, values[0])) {
    report_error(id);
    remove_track(link);
  }
}

static void queue_pcm(ShiaAudio *audio, Uint32 id, const Uint8 *bytes, Uint32 length) {
  AudioTrack **link = find_track(audio, id);
  AudioTrack *track = *link;
  if (track == NULL || length % track->stride != 0) return;
  if (!SDL_PutAudioStreamData(track->stream, bytes, (int)length)
      || (!track->bound && (!SDL_SetAudioStreamGetCallback(track->stream, inspect_request, track)
        || !SDL_BindAudioStream(audio->device, track->stream)))
      || (!audio->running && !SDL_ResumeAudioDevice(audio->device))) {
    report_error(id);
    remove_track(link);
    return;
  }
  audio->running = true;
  track->bound = true;
  track->submitted += length / track->stride;
}

static void report_state(ShiaAudio *audio, Uint32 poll) {
  for (AudioTrack *track = audio->tracks; track != NULL; track = track->next) {
    SDL_LockAudioStream(track->stream);
    const int bytes = SDL_GetAudioStreamQueued(track->stream);
    const Uint64 short_reads = track->short_reads;
    const Uint64 mix_time = track->last_mix_time;
    SDL_UnlockAudioStream(track->stream);
    const Uint64 now = SDL_GetTicksNS();
    const Uint64 mix_age_us = mix_time == 0 ? 0 : (now - mix_time) / 1000;
    if (bytes >= 0) printf("audio-state %u %llu %u %llu %llu %llu %u\n", (unsigned)track->id,
      (unsigned long long)track->submitted, (unsigned)bytes / track->stride, (unsigned long long)short_reads,
      (unsigned long long)mix_age_us, (unsigned long long)now, (unsigned)poll);
  }
  if (audio->device == 0) return;
  const Uint64 counts = atomic_exchange_explicit(&audio->blocks, 0, memory_order_relaxed);
  const unsigned frames = atomic_exchange_explicit(&audio->frames, 0, memory_order_relaxed);
  const unsigned peak = atomic_exchange_explicit(&audio->peak, 0, memory_order_relaxed);
  const unsigned max_interval = atomic_exchange_explicit(&audio->max_interval_us, 0, memory_order_relaxed);
  printf("audio-output %u %u %u %u %u %llu %u\n", (unsigned)(Uint32)counts, (unsigned)(counts >> 32), frames, peak,
    max_interval, (unsigned long long)SDL_GetTicksNS(), (unsigned)poll);
}

static void finish_pcm(ShiaAudio *audio, Uint32 id) {
  AudioTrack **link = find_track(audio, id);
  AudioTrack *track = *link;
  if (track == NULL) return;
  SDL_LockAudioStream(track->stream);
  const bool flushed = SDL_FlushAudioStream(track->stream);
  track->finishing = flushed;
  SDL_UnlockAudioStream(track->stream);
  if (!flushed) {
    report_error(id);
    remove_track(link);
  }
}

ShiaAudio *shia_audio_create(void) {
  ShiaAudio *audio = SDL_calloc(1, sizeof *audio);
  if (audio != NULL) {
    atomic_init(&audio->blocks, 0);
    atomic_init(&audio->frames, 0);
    atomic_init(&audio->peak, 0);
    atomic_init(&audio->max_interval_us, 0);
    atomic_init(&audio->last_mix_time, 0);
    open_device(audio);
  }
  return audio;
}

void shia_audio_destroy(ShiaAudio *audio) {
  if (audio == NULL) return;
  while (audio->tracks != NULL) remove_track(&audio->tracks);
  if (audio->device != 0) SDL_CloseAudioDevice(audio->device);
  SDL_free(audio);
}

bool shia_audio_packet_valid(Uint32 kind, Uint32 length) {
  switch (kind) {
    case PACKET_AUDIO_CONFIGURE: return length == 8;
    case PACKET_AUDIO_PCM: return length > 0 && length <= 1024 * 1024;
    case PACKET_AUDIO_REMOVE:
    case PACKET_AUDIO_POLL:
    case PACKET_AUDIO_FINISH: return length == 0;
    default: return false;
  }
}

void shia_audio_receive(ShiaAudio *audio, Uint32 kind, Uint32 id, Uint32 rate, Uint32 channels, Uint8 *bytes, Uint32 length) {
  if (audio == NULL) return;
  switch (kind) {
    case PACKET_AUDIO_CONFIGURE: configure(audio, id, rate, channels, bytes); break;
    case PACKET_AUDIO_PCM: queue_pcm(audio, id, bytes, length); break;
    case PACKET_AUDIO_FINISH: finish_pcm(audio, id); break;
    case PACKET_AUDIO_REMOVE:
      remove_track(find_track(audio, id));
      if (audio->tracks == NULL && audio->running && SDL_PauseAudioDevice(audio->device)) {
        audio->running = false;
        atomic_store_explicit(&audio->last_mix_time, 0, memory_order_relaxed);
        printf("audio-idle %llu\n", (unsigned long long)SDL_GetTicksNS());
      }
      break;
    case PACKET_AUDIO_POLL:
      if (audio->device == 0) open_device(audio);
      report_state(audio, id);
      break;
  }
}
