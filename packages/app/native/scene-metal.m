#import <CoreVideo/CoreVideo.h>
#import <Metal/Metal.h>
#include <sys/mman.h>
#include <unistd.h>

CVPixelBufferRef shia_import_frame(int fd, off_t offset, size_t width, size_t height) {
  @autoreleasepool {
    if (@available(macOS 11.0, *)) {
      if (!width || !height || width > 12288 || height > 12288 || width * height > (4u << 20)) return NULL;
      const size_t pitch = width * 4, length = pitch * height;
      if (length < (1u << 20) || pitch % 256 || offset % getpagesize()) return NULL;
      id<MTLDevice> device = MTLCreateSystemDefaultDevice();
      if (!device.hasUnifiedMemory || ![device supportsFamily:MTLGPUFamilyApple1]) return NULL;
      NSDictionary *attributes = @{ (__bridge NSString *)kCVPixelBufferIOSurfacePropertiesKey: @{},
        (__bridge NSString *)kCVPixelBufferMetalCompatibilityKey: @YES };
      CVPixelBufferRef pixels = NULL;
      if (CVPixelBufferCreate(NULL, width, height, kCVPixelFormatType_32BGRA,
            (__bridge CFDictionaryRef)attributes, &pixels) != kCVReturnSuccess) return NULL;
      IOSurfaceRef surface = CVPixelBufferGetIOSurface(pixels);
      MTLTextureDescriptor *description = [MTLTextureDescriptor texture2DDescriptorWithPixelFormat:MTLPixelFormatRGBA8Unorm
        width:width height:height mipmapped:NO];
      id<MTLTexture> target = surface ? [device newTextureWithDescriptor:description iosurface:surface plane:0] : nil;
      const size_t size = (length + getpagesize() - 1) & ~((size_t)getpagesize() - 1);
      void *base = target ? mmap(NULL, size, PROT_READ, MAP_SHARED, fd, offset) : MAP_FAILED;
      if (base == MAP_FAILED) {
        CVPixelBufferRelease(pixels);
        return NULL;
      }
      id<MTLBuffer> source = [device newBufferWithBytesNoCopy:base length:size options:MTLResourceStorageModeShared
        deallocator:^(void *address, NSUInteger bytes) { munmap(address, bytes); }];
      if (!source) {
        munmap(base, size);
        CVPixelBufferRelease(pixels);
        return NULL;
      }
      id<MTLCommandQueue> queue = [device newCommandQueueWithMaxCommandBufferCount:1];
      id<MTLCommandBuffer> command = [queue commandBuffer];
      id<MTLBlitCommandEncoder> blit = [command blitCommandEncoder];
      if (blit) {
        [blit copyFromBuffer:source sourceOffset:0 sourceBytesPerRow:pitch sourceBytesPerImage:length
          sourceSize:MTLSizeMake(width, height, 1) toTexture:target destinationSlice:0 destinationLevel:0
          destinationOrigin:MTLOriginMake(0, 0, 0)];
        [blit endEncoding];
        [command commit];
        [command waitUntilCompleted];
        if (command.status == MTLCommandBufferStatusCompleted) return pixels;
      }
      CVPixelBufferRelease(pixels);
    }
    return NULL;
  }
}
