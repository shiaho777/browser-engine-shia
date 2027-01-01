#include <avif/avif.h>
#include <emscripten/emscripten.h>
#include <stdint.h>
#include <stdlib.h>

typedef struct {
    avifDecoder *decoder;
    uint8_t *input;
    uint8_t *pixels;
    uint32_t geometry[6];
} ShiaAvif;

EMSCRIPTEN_KEEPALIVE
void shia_avif_close(ShiaAvif *state) {
    if (!state) return;
    avifDecoderDestroy(state->decoder);
    free(state->pixels);
    free(state->input);
    free(state);
}

EMSCRIPTEN_KEEPALIVE
ShiaAvif *shia_avif_open(uint8_t *input, size_t length) {
    ShiaAvif *state = calloc(1, sizeof(*state));
    if (!state) {
        free(input);
        return NULL;
    }
    state->input = input;
    state->decoder = avifDecoderCreate();
    if (!state->decoder) {
        free(input);
        free(state);
        return NULL;
    }
    avifDecoder *decoder = state->decoder;
    decoder->maxThreads = 1;
    decoder->imageSizeLimit = 16777216;
    decoder->imageDimensionLimit = 16384;
    decoder->ignoreExif = AVIF_TRUE;
    decoder->ignoreXMP = AVIF_TRUE;
    decoder->strictFlags &= ~(AVIF_STRICT_PIXI_REQUIRED | AVIF_STRICT_CLAP_VALID);
    if (avifDecoderSetIOMemory(decoder, input, length) != AVIF_RESULT_OK ||
        avifDecoderParse(decoder) != AVIF_RESULT_OK) {
        shia_avif_close(state);
        return NULL;
    }
    const avifImage *image = decoder->image;
    if (!image->width || !image->height ||
        (uint64_t)image->width * image->height > decoder->imageSizeLimit ||
        decoder->imageCount < 1) {
        shia_avif_close(state);
        return NULL;
    }
    state->geometry[0] = image->width;
    state->geometry[1] = image->height;
    state->geometry[2] = image->width;
    state->geometry[3] = image->height;
    if (image->transformFlags & AVIF_TRANSFORM_CLAP) {
        avifCropRect crop;
        avifDiagnostics diagnostic = { 0 };
        if (avifCropRectFromCleanApertureBox(&crop, &image->clap, image->width, image->height, &diagnostic) &&
            crop.x == 0 && crop.y == 0) {
            state->geometry[2] = crop.width;
            state->geometry[3] = crop.height;
        }
    }
    state->geometry[4] = image->transformFlags & AVIF_TRANSFORM_IROT ? image->irot.angle : 0;
    state->geometry[5] = image->transformFlags & AVIF_TRANSFORM_IMIR ? image->imir.axis + 1 : 0;
    return state;
}

EMSCRIPTEN_KEEPALIVE
const uint32_t *shia_avif_geometry(const ShiaAvif *state) {
    return state->geometry;
}

EMSCRIPTEN_KEEPALIVE
int shia_avif_count(const ShiaAvif *state) {
    return state->decoder->imageCount;
}

EMSCRIPTEN_KEEPALIVE
int shia_avif_repetition(const ShiaAvif *state) {
    return state->decoder->repetitionCount;
}

EMSCRIPTEN_KEEPALIVE
double shia_avif_duration(const ShiaAvif *state, uint32_t index) {
    avifImageTiming timing;
    return avifDecoderNthImageTiming(state->decoder, index, &timing) == AVIF_RESULT_OK ? timing.duration * 1000 : -1;
}

EMSCRIPTEN_KEEPALIVE
const uint8_t *shia_avif_frame(ShiaAvif *state, uint32_t index) {
    avifDecoder *decoder = state->decoder;
    if (avifDecoderNthImage(decoder, index) != AVIF_RESULT_OK) return NULL;
    const avifImage *image = decoder->image;
    if (image->width != state->geometry[0] || image->height != state->geometry[1]) return NULL;
    avifRGBImage rgb;
    avifRGBImageSetDefaults(&rgb, image);
    rgb.depth = 8;
    rgb.format = AVIF_RGB_FORMAT_RGBA;
    rgb.rowBytes = rgb.width * 4;
    if (!state->pixels) state->pixels = malloc((size_t)rgb.rowBytes * rgb.height);
    if (!state->pixels) return NULL;
    rgb.pixels = state->pixels;
    return avifImageYUVToRGB(image, &rgb) == AVIF_RESULT_OK ? state->pixels : NULL;
}
