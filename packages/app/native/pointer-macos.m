#import <AppKit/AppKit.h>
#include <SDL3/SDL.h>

void shia_activate_window(SDL_Window *window) {
  if (!SDL_GetPointerProperty(SDL_GetWindowProperties(window), SDL_PROP_WINDOW_COCOA_WINDOW_POINTER, NULL)) return;
  [NSApp setActivationPolicy:NSApplicationActivationPolicyRegular];
  if (@available(macOS 14.0, *)) [NSApp activate];
  else [NSApp activateIgnoringOtherApps:YES];
}

void shia_configure_floating_journey_window(SDL_Window *window) {
  const SDL_PropertiesID properties = SDL_GetWindowProperties(window);
  NSWindow *native = (__bridge NSWindow *)SDL_GetPointerProperty(properties, SDL_PROP_WINDOW_COCOA_WINDOW_POINTER, NULL);
  if (native == nil) return;
  NSWindowCollectionBehavior behavior = native.collectionBehavior;
  behavior &= ~(NSWindowCollectionBehaviorMoveToActiveSpace | NSWindowCollectionBehaviorFullScreenPrimary |
                NSWindowCollectionBehaviorFullScreenNone);
  behavior |= NSWindowCollectionBehaviorCanJoinAllSpaces | NSWindowCollectionBehaviorFullScreenAuxiliary;
  if (@available(macOS 13.0, *)) {
    behavior &= ~(NSWindowCollectionBehaviorPrimary | NSWindowCollectionBehaviorAuxiliary);
    behavior |= NSWindowCollectionBehaviorCanJoinAllApplications;
  }
  native.collectionBehavior = behavior;
  NSScreen *screen = native.screen ?: NSScreen.mainScreen;
  if (screen == nil) return;
  const NSRect area = screen.visibleFrame;
  const NSRect frame = native.frame;
  const CGFloat x = MAX(NSMinX(area), NSMaxX(area) - NSWidth(frame) - 24.0);
  const CGFloat y = NSMinY(area) + MAX(0.0, MIN(24.0, NSHeight(area) - NSHeight(frame)));
  [native setFrameOrigin:NSMakePoint(x, y)];
  native.level = NSStatusWindowLevel;
}

void *shia_observe_mouse_button(SDL_Window *window, Uint32 event_type) {
  const SDL_PropertiesID properties = SDL_GetWindowProperties(window);
  NSWindow *native = (__bridge NSWindow *)SDL_GetPointerProperty(properties, SDL_PROP_WINDOW_COCOA_WINDOW_POINTER, NULL);
  if (native == nil) return NULL;
  for (NSMenuItem *item in NSApp.windowsMenu.itemArray) {
    if (item.action == @selector(performClose:) && [item.keyEquivalent isEqualToString:@"w"]) {
      item.keyEquivalent = @"";
    }
  }
  const NSEventMask buttons = NSEventMaskLeftMouseDown | NSEventMaskLeftMouseUp |
    NSEventMaskRightMouseDown | NSEventMaskRightMouseUp | NSEventMaskOtherMouseDown | NSEventMaskOtherMouseUp;
  id monitor = [NSEvent addLocalMonitorForEventsMatchingMask:buttons handler:^NSEvent *(NSEvent *event) {
    if (event.window != native || event.buttonNumber > 2) return event;
    NSView *view = native.contentView;
    const NSPoint point = [view convertPoint:event.locationInWindow fromView:nil];
    const NSRect bounds = view.bounds;
    SDL_Event pointer = { .type = event_type };
    const Uint8 buttonCodes[] = {SDL_BUTTON_LEFT, SDL_BUTTON_RIGHT, SDL_BUTTON_MIDDLE};
    pointer.button.button = buttonCodes[event.buttonNumber];
    pointer.button.down = event.type == NSEventTypeLeftMouseDown || event.type == NSEventTypeRightMouseDown ||
      event.type == NSEventTypeOtherMouseDown;
    pointer.button.x = (float)(point.x - NSMinX(bounds));
    pointer.button.y = (float)(view.isFlipped ? point.y - NSMinY(bounds) : NSMaxY(bounds) - point.y);
    SDL_PushEvent(&pointer);
    return event;
  }];
  return (void *)CFBridgingRetain(monitor);
}

void shia_stop_observing_mouse(void *monitor) {
  if (monitor != NULL) [NSEvent removeMonitor:CFBridgingRelease(monitor)];
}

SDL_Texture *shia_address_texture(SDL_Renderer *renderer, const char *text) {
  @autoreleasepool {
    NSString *line = [NSString stringWithUTF8String:text];
    if (line.length == 0) return NULL;
    const NSInteger width = 16 * SDL_utf8strlen(text);
    NSBitmapImageRep *bitmap = [[NSBitmapImageRep alloc] initWithBitmapDataPlanes:NULL pixelsWide:width
      pixelsHigh:40 bitsPerSample:8 samplesPerPixel:4 hasAlpha:YES isPlanar:NO colorSpaceName:NSDeviceRGBColorSpace
      bitmapFormat:NSBitmapFormatAlphaNonpremultiplied bytesPerRow:width * 4 bitsPerPixel:32];
    if (!bitmap) return NULL;
    NSGraphicsContext *context = [NSGraphicsContext graphicsContextWithBitmapImageRep:bitmap];
    if (!context) return NULL;
    [NSGraphicsContext saveGraphicsState];
    NSGraphicsContext.currentContext = context;
    NSRectFillUsingOperation(NSMakeRect(0, 0, width, 40), NSCompositingOperationClear);
    NSDictionary *attributes = @{NSForegroundColorAttributeName: NSColor.whiteColor,
      NSFontAttributeName: [NSFont monospacedSystemFontOfSize:26 weight:NSFontWeightRegular]};
    __block CGFloat x = 0;
    [line enumerateSubstringsInRange:NSMakeRange(0, line.length) options:NSStringEnumerationByComposedCharacterSequences
      usingBlock:^(NSString *glyph, NSRange range, NSRange enclosing, BOOL *stop) {
        const CGFloat advance = 16 * SDL_utf8strlen(glyph.UTF8String);
        const NSSize size = [glyph sizeWithAttributes:attributes];
        const CGFloat scale = MIN(1, advance / MAX(1, size.width));
        [NSGraphicsContext saveGraphicsState];
        NSAffineTransform *transform = [NSAffineTransform transform];
        [transform translateXBy:x yBy:(40 - size.height * scale) / 2];
        [transform scaleBy:scale];
        [transform concat];
        [glyph drawAtPoint:NSZeroPoint withAttributes:attributes];
        [NSGraphicsContext restoreGraphicsState];
        x += advance;
        (void)range;
        (void)enclosing;
        (void)stop;
      }];
    [NSGraphicsContext restoreGraphicsState];
    SDL_Surface *surface = SDL_CreateSurfaceFrom((int)width, 40, SDL_PIXELFORMAT_RGBA32, bitmap.bitmapData, (int)bitmap.bytesPerRow);
    if (!surface) return NULL;
    SDL_Texture *texture = SDL_CreateTextureFromSurface(renderer, surface);
    SDL_DestroySurface(surface);
    return texture;
  }
}
