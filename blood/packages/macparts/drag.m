// Drags a file out of the window: the file itself, or a promise that writes a copy under another name where it
// is let go. The program calls macparts_drag_file when it sees its own drag gesture begin.
#import "macparts.h"
#import <UniformTypeIdentifiers/UniformTypeIdentifiers.h>

@interface MacpartsSource : NSObject <NSDraggingSource, NSFilePromiseProviderDelegate>
@property uint64_t host;
@end

/// The last press or drag of the left button: a drag can only start from such an event.
static NSEvent *g_mouse;

static NSOperationQueue *writers(void) {
    static NSOperationQueue *q;
    if (!q) { q = [NSOperationQueue new]; q.qualityOfService = NSQualityOfServiceUserInitiated; }
    return q;
}

@implementation MacpartsSource
- (NSDragOperation)draggingSession:(NSDraggingSession *)session sourceOperationMaskForDraggingContext:(NSDraggingContext)context {
    return NSDragOperationCopy;
}
- (void)draggingSession:(NSDraggingSession *)session endedAtPoint:(NSPoint)point operation:(NSDragOperation)operation {
    // AppKit keeps the release of the button to itself. Hand one to the window, far outside it, so the
    // program does not go on thinking the button is down.
    NSWindow *win = macparts_window(self.host);
    if (win) {
        NSEvent *up = [NSEvent mouseEventWithType:NSEventTypeLeftMouseUp location:NSMakePoint(-100, -100) modifierFlags:0
            timestamp:NSProcessInfo.processInfo.systemUptime windowNumber:win.windowNumber context:nil eventNumber:0 clickCount:1 pressure:0];
        [NSApp postEvent:up atStart:NO];
    }
    g_mouse = nil;
    macparts_push(self.host, @[@"dragend", [NSString stringWithFormat:@"%lu", (unsigned long)operation]]);
}
- (NSString *)filePromiseProvider:(NSFilePromiseProvider *)provider fileNameForType:(NSString *)type {
    return [provider.userInfo[1] lastPathComponent];
}
- (void)filePromiseProvider:(NSFilePromiseProvider *)provider writePromiseToURL:(NSURL *)url completionHandler:(void (^)(NSError *))done {
    NSError *error = nil;
    [NSFileManager.defaultManager copyItemAtURL:[NSURL fileURLWithPath:provider.userInfo[0]] toURL:url error:&error];
    done(error);
    BOOL ok = error == nil;
    uint64_t host = self.host;
    dispatch_async(dispatch_get_main_queue(), ^{ macparts_push(host, @[@"promised", ok ? @"ok" : @"failed"]); });
}
- (NSOperationQueue *)operationQueueForFilePromiseProvider:(NSFilePromiseProvider *)provider { return writers(); }
@end

/// Watches the left button. Call once before the first drag.
void macparts_drag_ready(uint64_t host) {
    static id monitor;
    if (!monitor) monitor = [NSEvent addLocalMonitorForEventsMatchingMask:NSEventMaskLeftMouseDown | NSEventMaskLeftMouseDragged
        handler:^NSEvent *(NSEvent *e) { g_mouse = e; return e; }];
}

/// `name` empty: drags the file at `path`. Otherwise promises a copy of it called `name`. 0: not started.
uint32_t macparts_drag_file(uint64_t host, const uint8_t *path, size_t path_len, const uint8_t *name, size_t name_len) {
    static MacpartsSource *source;
    NSWindow *win = macparts_window(host);
    NSString *file = [[NSString alloc] initWithBytes:path length:path_len encoding:NSUTF8StringEncoding];
    NSString *as = [[NSString alloc] initWithBytes:name length:name_len encoding:NSUTF8StringEncoding];
    if (!win || !g_mouse || g_mouse.window != win || ![NSFileManager.defaultManager fileExistsAtPath:file]) return 0;
    if (!source) source = [MacpartsSource new];
    source.host = host;
    id<NSPasteboardWriting> writer;
    if (as.length) {
        UTType *type = [UTType typeWithFilenameExtension:as.pathExtension] ?: UTTypeData;
        NSFilePromiseProvider *promise = [[NSFilePromiseProvider alloc] initWithFileType:type.identifier delegate:source];
        promise.userInfo = @[file, as];
        writer = promise;
    } else {
        writer = [NSURL fileURLWithPath:file];
    }
    NSDraggingItem *item = [[NSDraggingItem alloc] initWithPasteboardWriter:writer];
    NSView *view = win.contentView;
    NSPoint at = [view convertPoint:g_mouse.locationInWindow fromView:nil];
    [item setDraggingFrame:NSMakeRect(at.x - 16, at.y - 16, 32, 32) contents:[NSWorkspace.sharedWorkspace iconForFile:file]];
    [view beginDraggingSessionWithItems:@[item] event:g_mouse source:source];
    return 1;
}
