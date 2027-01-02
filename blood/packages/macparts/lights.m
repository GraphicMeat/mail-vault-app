// Puts the window's close, minimize and zoom buttons in the middle of the header row, as MailVault does.
// AppKit puts them back on a resize, a title or theme change and after full screen, mostly without telling, so they
// are looked at before each time the window is drawn.
#import "macparts.h"
#import <objc/runtime.h>

/// Where a window's buttons are held: from its left edge, and their middle from its top.
static char HELD;

/// `left`: left edge of the close button. `middle`: middle of the buttons, from the top of the window.
static void place(NSWindow *win, double left, double middle_y) {
    // In full screen the buttons live in a bar of their own.
    if (win.styleMask & NSWindowStyleMaskFullScreen) return;
    NSButton *close = [win standardWindowButton:NSWindowCloseButton];
    NSButton *mini = [win standardWindowButton:NSWindowMiniaturizeButton];
    NSButton *zoom = [win standardWindowButton:NSWindowZoomButton];
    NSView *bar = close.superview.superview;
    if (!close || !mini || !zoom || !bar) return;
    // The bar must reach below the buttons, or their lower part takes no clicks.
    CGFloat high = middle_y + NSHeight(close.frame) / 2 + 9;
    NSRect frame = bar.frame;
    frame.size.height = high;
    frame.origin.y = NSHeight(win.frame) - high;
    if (!NSEqualRects(frame, bar.frame)) bar.frame = frame;
    CGFloat step = NSMinX(mini.frame) - NSMinX(close.frame);
    NSUInteger i = 0;
    for (NSButton *b in @[close, mini, zoom]) {
        NSPoint middle = [b.superview convertPoint:NSMakePoint(0, NSHeight(win.frame) - middle_y) fromView:nil];
        NSPoint at = NSMakePoint(left + step * i++, middle.y - NSHeight(b.frame) / 2);
        if (!NSEqualPoints(at, b.frame.origin)) [b setFrameOrigin:at];
    }
}

static void place_held(NSWindow *win) {
    NSValue *held = objc_getAssociatedObject(win, &HELD);
    if (held) place(win, held.pointValue.x, held.pointValue.y);
}

/// Again with another place: the buttons are held there from now on.
void macparts_hold_window(NSWindow *win, double left, double middle) {
    BOOL held = objc_getAssociatedObject(win, &HELD) != nil;
    objc_setAssociatedObject(win, &HELD, [NSValue valueWithPoint:NSMakePoint(left, middle)], OBJC_ASSOCIATION_RETAIN);
    place_held(win);
    if (held) return;
    __weak NSWindow *weak = win;
    [NSNotificationCenter.defaultCenter addObserverForName:NSWindowDidResizeNotification object:win queue:nil usingBlock:^(NSNotification *n) {
        if (weak) place_held(weak);
    }];
    // Core Animation draws at order 2000000 of the same moment.
    CFRunLoopObserverRef look = CFRunLoopObserverCreateWithHandler(NULL, kCFRunLoopBeforeWaiting | kCFRunLoopExit, true, 1999999, ^(CFRunLoopObserverRef me, CFRunLoopActivity a) {
        if (weak) place_held(weak);
        else CFRunLoopObserverInvalidate(me);
    });
    CFRunLoopAddObserver(CFRunLoopGetMain(), look, kCFRunLoopCommonModes);
    CFRelease(look);
}

void macparts_raise(uint64_t host) {
    NSWindow *win = macparts_window(host);
    if (win.miniaturized) [win deminiaturize:nil];
    [win makeKeyAndOrderFront:nil];
}

void macparts_hold_lights(uint64_t host, double left, double middle) {
    NSWindow *win = macparts_window(host);
    if (win) macparts_hold_window(win, left, middle);
}
