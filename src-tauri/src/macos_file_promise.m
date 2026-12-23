#import <AppKit/AppKit.h>
#include <stdint.h>
#include <stdlib.h>

// Rust owns each context until it is handed to this API. Every path releases
// each context exactly once, including a failed AppKit drag start.
typedef int32_t (*WetermPromiseWrite)(void *context, const char *destination, char *error, size_t error_capacity);
typedef void (*WetermPromiseRelease)(void *context);

typedef struct {
    const char *name;
    int32_t is_directory;
    void *context;
    WetermPromiseWrite write;
    WetermPromiseRelease release;
} WetermPromiseItem;

@class WetermDragSource;

@interface WetermPromiseDelegate : NSObject <NSFilePromiseProviderDelegate>
@property(nonatomic, copy) NSString *promiseName;
@property(nonatomic, assign) void *context;
@property(nonatomic, assign) WetermPromiseWrite writeCallback;
@property(nonatomic, assign) WetermPromiseRelease releaseCallback;
@property(nonatomic, weak) WetermDragSource *source;
@property(nonatomic, strong) NSOperationQueue *promiseQueue;
- (instancetype)initWithItem:(WetermPromiseItem)item source:(WetermDragSource *)source;
@end

@interface WetermDragSource : NSObject <NSDraggingSource>
@property(nonatomic, strong) NSMutableArray<WetermPromiseDelegate *> *delegates;
@property(nonatomic, assign) NSUInteger activeWrites;
@property(nonatomic, assign) BOOL didEndDrag;
- (void)promiseStarted;
- (void)promiseFinished;
- (void)markDragEnded;
@end

static NSMutableSet<WetermDragSource *> *WetermActiveDragSources;
static NSLock *WetermActiveDragSourcesLock;

static void WetermInitializeRegistry(void) {
    static dispatch_once_t onceToken;
    dispatch_once(&onceToken, ^{
        WetermActiveDragSources = [NSMutableSet set];
        WetermActiveDragSourcesLock = [[NSLock alloc] init];
    });
}

static void WetermRetainSource(WetermDragSource *source) {
    WetermInitializeRegistry();
    [WetermActiveDragSourcesLock lock];
    [WetermActiveDragSources addObject:source];
    [WetermActiveDragSourcesLock unlock];
}

static void WetermReleaseSourceIfFinished(WetermDragSource *source) {
    if (!source) return;
    BOOL canRelease = NO;
    @synchronized (source) {
        canRelease = source.didEndDrag && source.activeWrites == 0;
    }
    if (!canRelease) return;
    WetermInitializeRegistry();
    [WetermActiveDragSourcesLock lock];
    [WetermActiveDragSources removeObject:source];
    [WetermActiveDragSourcesLock unlock];
}

@implementation WetermPromiseDelegate

- (instancetype)initWithItem:(WetermPromiseItem)item source:(WetermDragSource *)source {
    self = [super init];
    if (self) {
        _promiseName = [[NSString alloc] initWithUTF8String:item.name ?: "download"];
        _context = item.context;
        _writeCallback = item.write;
        _releaseCallback = item.release;
        _source = source;
        _promiseQueue = [[NSOperationQueue alloc] init];
        _promiseQueue.name = @"com.weterm.file-promise";
        _promiseQueue.maxConcurrentOperationCount = 2;
        _promiseQueue.qualityOfService = NSQualityOfServiceUserInitiated;
    }
    return self;
}

- (NSString *)filePromiseProvider:(NSFilePromiseProvider *)filePromiseProvider fileNameForType:(NSString *)fileType {
    return self.promiseName;
}

- (NSOperationQueue *)operationQueueForFilePromiseProvider:(NSFilePromiseProvider *)filePromiseProvider {
    return self.promiseQueue;
}

- (void)filePromiseProvider:(NSFilePromiseProvider *)provider
          writePromiseToURL:(NSURL *)url
          completionHandler:(void (^)(NSError * _Nullable))completionHandler {
    WetermDragSource *source = self.source;
    [source promiseStarted];

    char errorBuffer[2048] = {0};
    int32_t result = -1;
    if (self.writeCallback && self.context) {
        result = self.writeCallback(self.context, url.fileSystemRepresentation, errorBuffer, sizeof(errorBuffer));
    }
    NSError *error = nil;
    if (result != 0) {
        NSString *message = errorBuffer[0] ? [NSString stringWithUTF8String:errorBuffer] : @"Weterm could not write the promised file.";
        error = [NSError errorWithDomain:@"com.weterm.file-promise" code:result userInfo:@{NSLocalizedDescriptionKey: message}];
    }
    completionHandler(error);
    [source promiseFinished];
}

- (void)dealloc {
    if (_context && _releaseCallback) {
        _releaseCallback(_context);
        _context = NULL;
    }
}
@end

@implementation WetermDragSource

- (instancetype)init {
    self = [super init];
    if (self) _delegates = [NSMutableArray array];
    return self;
}

- (NSDragOperation)draggingSession:(NSDraggingSession *)session sourceOperationMaskForDraggingContext:(NSDraggingContext)context {
    return context == NSDraggingContextOutsideApplication ? NSDragOperationCopy : NSDragOperationNone;
}

- (BOOL)ignoreModifierKeysForDraggingSession:(NSDraggingSession *)session {
    return YES;
}

- (void)draggingSession:(NSDraggingSession *)session endedAtPoint:(NSPoint)screenPoint operation:(NSDragOperation)operation {
    [self markDragEnded];
}

- (void)promiseStarted {
    @synchronized (self) { self.activeWrites += 1; }
}

- (void)promiseFinished {
    @synchronized (self) { if (self.activeWrites > 0) self.activeWrites -= 1; }
    WetermReleaseSourceIfFinished(self);
}

- (void)markDragEnded {
    @synchronized (self) { self.didEndDrag = YES; }
    WetermReleaseSourceIfFinished(self);
}
@end

int32_t weterm_begin_file_promise_drag(void *windowPointer, const WetermPromiseItem *items, size_t count) {
    if (!items || count == 0) return 0;
    if (![NSThread isMainThread]) {
        for (size_t i = 0; i < count; i++) if (items[i].release && items[i].context) items[i].release(items[i].context);
        return 0;
    }

    NSWindow *window = (__bridge NSWindow *)windowPointer;
    NSView *view = window.contentView;
    if (!window || !view) {
        for (size_t i = 0; i < count; i++) if (items[i].release && items[i].context) items[i].release(items[i].context);
        return 0;
    }

    WetermDragSource *source = [[WetermDragSource alloc] init];
    NSMutableArray<NSDraggingItem *> *draggingItems = [NSMutableArray arrayWithCapacity:count];
    NSImage *fileIcon = [NSImage imageWithSystemSymbolName:@"doc.fill" accessibilityDescription:@"Remote file"];
    NSImage *folderIcon = [NSImage imageWithSystemSymbolName:@"folder.fill" accessibilityDescription:@"Remote folder"];

    for (size_t i = 0; i < count; i++) {
        WetermPromiseDelegate *delegate = [[WetermPromiseDelegate alloc] initWithItem:items[i] source:source];
        [source.delegates addObject:delegate];
        NSString *uti = items[i].is_directory ? @"public.folder" : @"public.data";
        NSFilePromiseProvider *provider = [[NSFilePromiseProvider alloc] initWithFileType:uti delegate:delegate];
        // delegate is weak on the provider API; keep it alive as userInfo while
        // Finder consumes the promise after the dragging session ends.
        provider.userInfo = delegate;
        NSDraggingItem *dragItem = [[NSDraggingItem alloc] initWithPasteboardWriter:provider];
        NSImage *icon = items[i].is_directory ? folderIcon : fileIcon;
        NSPoint screenPoint = NSEvent.mouseLocation;
        NSPoint windowPoint = [window convertPointFromScreen:screenPoint];
        NSPoint viewPoint = [view convertPoint:windowPoint fromView:nil];
        [dragItem setDraggingFrame:NSMakeRect(viewPoint.x - 12, viewPoint.y - 12, 24, 24) contents:icon];
        [draggingItems addObject:dragItem];
    }

    NSEvent *event = NSApp.currentEvent;
    if (!event || (event.type != NSEventTypeLeftMouseDown && event.type != NSEventTypeLeftMouseDragged)) {
        NSPoint screenPoint = NSEvent.mouseLocation;
        NSPoint windowPoint = [window convertPointFromScreen:screenPoint];
        event = [NSEvent mouseEventWithType:NSEventTypeLeftMouseDown
                                  location:windowPoint
                             modifierFlags:NSEventModifierFlagCommand
                                 timestamp:NSProcessInfo.processInfo.systemUptime
                              windowNumber:window.windowNumber
                                   context:nil
                               eventNumber:0
                                clickCount:1
                                  pressure:1.0];
    }

    WetermRetainSource(source);
    NSDraggingSession *session = [view beginDraggingSessionWithItems:draggingItems event:event source:source];
    if (!session) {
        [source markDragEnded];
        return 0;
    }
    session.animatesToStartingPositionsOnCancelOrFail = YES;
    session.draggingFormation = NSDraggingFormationNone;
    return 1;
}

int32_t weterm_render_sf_symbol_png(const char *symbol_name,
                                    uint32_t point_size,
                                    uint8_t *output,
                                    size_t output_capacity,
                                    size_t *required_size) {
    if (!symbol_name || !required_size || point_size < 8 || point_size > 64) return -1;
    @autoreleasepool {
        NSString *name = [NSString stringWithUTF8String:symbol_name];
        NSImage *symbol = [NSImage imageWithSystemSymbolName:name accessibilityDescription:nil];
        if (!symbol) return -1;
        NSImageSymbolConfiguration *configuration = [NSImageSymbolConfiguration configurationWithPointSize:point_size weight:NSFontWeightRegular];
        symbol = [symbol imageWithSymbolConfiguration:configuration];
        if (!symbol) return -1;

        NSInteger pixels = (NSInteger)point_size * 2;
        NSBitmapImageRep *bitmap = [[NSBitmapImageRep alloc] initWithBitmapDataPlanes:nil
            pixelsWide:pixels pixelsHigh:pixels bitsPerSample:8 samplesPerPixel:4 hasAlpha:YES
            isPlanar:NO colorSpaceName:NSCalibratedRGBColorSpace bytesPerRow:0 bitsPerPixel:0];
        if (!bitmap) return -1;
        NSGraphicsContext *graphics = [NSGraphicsContext graphicsContextWithBitmapImageRep:bitmap];
        [NSGraphicsContext saveGraphicsState];
        [NSGraphicsContext setCurrentContext:graphics];
        [[NSColor blackColor] set];
        [symbol drawInRect:NSMakeRect(0, 0, pixels, pixels)
                  fromRect:NSZeroRect
                 operation:NSCompositingOperationSourceOver
                  fraction:1.0
            respectFlipped:NO
                     hints:nil];
        [graphics flushGraphics];
        [NSGraphicsContext restoreGraphicsState];

        NSData *png = [bitmap representationUsingType:NSBitmapImageFileTypePNG properties:@{}];
        if (!png) return -1;
        *required_size = png.length;
        if (!output || output_capacity < png.length) return -2;
        memcpy(output, png.bytes, png.length);
        return 0;
    }
}

// Exercise the AppKit file-promise provider callback with an explicit destination
// URL. Finder invokes the same delegate callback after a drop, including a
// destination filename it chose to avoid a collision.
int32_t weterm_test_write_file_promise(const char *destination_url,
                                       const WetermPromiseItem *item,
                                       char *error_buffer,
                                       size_t error_capacity) {
    if (!destination_url || !item || !item->name) return 0;
    BOOL contextHandedOff = NO;
    @try {
        NSURL *destinationURL = [NSURL fileURLWithPath:[NSString stringWithUTF8String:destination_url]];
        WetermDragSource *source = [[WetermDragSource alloc] init];
        WetermPromiseDelegate *delegate = [[WetermPromiseDelegate alloc] initWithItem:*item source:source];
        contextHandedOff = YES;
        [source.delegates addObject:delegate];
        NSString *uti = item->is_directory ? @"public.folder" : @"public.data";
        NSFilePromiseProvider *provider = [[NSFilePromiseProvider alloc] initWithFileType:uti delegate:delegate];
        provider.userInfo = delegate;

        dispatch_semaphore_t done = dispatch_semaphore_create(0);
        __block NSError *writeError = nil;
        [delegate.promiseQueue addOperationWithBlock:^{
            [delegate filePromiseProvider:provider writePromiseToURL:destinationURL completionHandler:^(NSError * _Nullable errorOrNil) {
                writeError = errorOrNil;
                dispatch_semaphore_signal(done);
            }];
        }];
        long waited = dispatch_semaphore_wait(done, dispatch_time(DISPATCH_TIME_NOW, 60 * NSEC_PER_SEC));
        if (waited != 0) {
            if (error_buffer && error_capacity > 0) strlcpy(error_buffer, "Timed out writing the AppKit file promise", error_capacity);
            return 0;
        }
        if (writeError) {
            if (error_buffer && error_capacity > 0) strlcpy(error_buffer, writeError.localizedDescription.UTF8String, error_capacity);
            return 0;
        }
        return 1;
    } @catch (NSException *exception) {
        if (error_buffer && error_capacity > 0) strlcpy(error_buffer, exception.reason.UTF8String ?: "AppKit file promise exception", error_capacity);
        if (!contextHandedOff && item->release && item->context) item->release(item->context);
        return 0;
    }
}
