// A window that is drawn anew for each size while its edge is dragged or its green button pressed.
// AppKit keeps the thread in both until they are over, and Blood draws nothing meanwhile for a window whose drawing goes
// by its size. So AppKit only says that an edge was taken, and which events follow is for this file; each of them goes
// through the program's own loop, which draws.
#import "macparts.h"
#import <objc/runtime.h>

/// How near to an edge, and along it to a corner, AppKit takes it for that (checks/edges_check.m).
#define EDGE 8.0
#define CORNER 16.0

static char FOLLOWED;
static __weak NSWindow *g_taken, *g_win;
static NSRect g_from;
static NSPoint g_hand; // where the button was pressed
static int g_x, g_y; // -1: the left or lower edge moves, 1: the right or upper one

/// On the screen and not in the window, which moves with its left and lower edge.
static NSPoint hand(NSEvent *e) {
    CGPoint p = CGEventGetLocation(e.CGEvent);
    return NSMakePoint(p.x, NSMaxY(NSScreen.screens[0].frame) - p.y);
}

static int side(double at, double low, double high, double near) { return at - low < near ? -1 : high - at < near ? 1 : 0; }

static bool take(NSWindow *win, NSPoint p) {
    NSRect f = win.frame;
    g_x = side(p.x, NSMinX(f), NSMaxX(f), EDGE), g_y = side(p.y, NSMinY(f), NSMaxY(f), EDGE);
    if (g_x && !g_y) g_y = side(p.y, NSMinY(f), NSMaxY(f), CORNER);
    else if (g_y && !g_x) g_x = side(p.x, NSMinX(f), NSMaxX(f), CORNER);
    return g_x || g_y;
}

static void follow(NSWindow *win, NSPoint p) {
    NSRect r = g_from, in = win.screen.visibleFrame;
    for (NSScreen *s in NSScreen.screens) if (NSPointInRect(p, s.frame)) in = s.visibleFrame;
    NSSize least = [win frameRectForContentRect:(NSRect){NSZeroPoint, win.contentMinSize}].size, most = win.maxSize;
    least = NSMakeSize(MAX(least.width, win.minSize.width), MAX(least.height, win.minSize.height));
    double x = p.x - g_hand.x, y = p.y - g_hand.y;
    // Not under the menu bar or the Dock, but where it was already it may stay.
    if (g_y < 0) y = MAX(y, MIN(0, NSMinY(in) - NSMinY(g_from)));
    if (g_y > 0) y = MIN(y, MAX(0, NSMaxY(in) - NSMaxY(g_from)));
    r.size.width = round(MIN(MAX(NSWidth(g_from) + g_x * x, least.width), most.width));
    r.size.height = round(MIN(MAX(NSHeight(g_from) + g_y * y, least.height), most.height));
    if (g_x < 0) r.origin.x = NSMaxX(g_from) - NSWidth(r);
    if (g_y < 0) r.origin.y = NSMaxY(g_from) - NSHeight(r);
    if (!NSEqualRects(r, win.frame)) [win setFrame:r display:YES];
    if (@available(macOS 15.0, *)) {
        NSCursorFrameResizePosition at = (g_x < 0 ? NSCursorFrameResizePositionLeft : g_x > 0 ? NSCursorFrameResizePositionRight : 0)
            | (g_y < 0 ? NSCursorFrameResizePositionBottom : g_y > 0 ? NSCursorFrameResizePositionTop : 0);
        [[NSCursor frameResizeCursorFromPosition:at inDirections:NSCursorFrameResizeDirectionsAll] set];
    }
}

static void (*zoom_frame)(id, SEL, NSRect, BOOL, BOOL);
/// The green button: as long and as far as AppKit's own way, which keeps the thread, but step by step through the loop.
static void animated_frame(NSWindow *win, SEL s, NSRect r, BOOL display, BOOL animate) {
    if (!animate || !objc_getAssociatedObject(win, &FOLLOWED)) { zoom_frame(win, s, r, display, animate); return; }
    [NSAnimationContext runAnimationGroup:^(NSAnimationContext *c) {
        c.duration = [win animationResizeTime:r];
        [win.animator setFrame:r display:display];
    }];
}

void macparts_follow_window(NSWindow *win) {
    if (!win || objc_getAssociatedObject(win, &FOLLOWED)) return;
    objc_setAssociatedObject(win, &FOLLOWED, @YES, OBJC_ASSOCIATION_RETAIN);
    static id monitor;
    if (!monitor) {
        monitor = [NSEvent addLocalMonitorForEventsMatchingMask:NSEventMaskLeftMouseDown | NSEventMaskLeftMouseDragged | NSEventMaskLeftMouseUp
            handler:^NSEvent *(NSEvent *e) {
                NSWindow *win = g_win;
                if (e.type == NSEventTypeLeftMouseDown) { g_win = nil; g_hand = hand(e); return e; }
                if (!win) return e;
                if (e.type == NSEventTypeLeftMouseUp) g_win = nil;
                follow(win, hand(e));
                return nil;
            }];
        Method m = class_getInstanceMethod(NSWindow.class, @selector(setFrame:display:animate:));
        zoom_frame = (void *)method_setImplementation(m, (IMP)animated_frame);
        // Once for all windows: one that asks for its own hears those of a closed window that lay at the same address.
        [NSNotificationCenter.defaultCenter addObserverForName:NSWindowWillStartLiveResizeNotification object:nil queue:nil usingBlock:^(NSNotification *n) {
            NSWindow *win = n.object;
            if (!objc_getAssociatedObject(win, &FOLLOWED)) return;
            NSEvent *e = NSApp.currentEvent;
            // It begins with the press, before macOS 27 with the first move after it.
            // With these keys both sides move, or the shape is kept: AppKit's.
            if ((e.type != NSEventTypeLeftMouseDown && e.type != NSEventTypeLeftMouseDragged) || e.window != win || e.modifierFlags & (NSEventModifierFlagOption | NSEventModifierFlagShift)) return;
            if (!take(win, g_hand)) return;
            g_taken = win, g_from = win.frame;
            [NSApp postEvent:[NSEvent mouseEventWithType:NSEventTypeLeftMouseUp location:e.locationInWindow modifierFlags:0 timestamp:e.timestamp
                windowNumber:e.windowNumber context:nil eventNumber:e.eventNumber clickCount:1 pressure:0] atStart:YES];
        }];
        [NSNotificationCenter.defaultCenter addObserverForName:NSWindowDidEndLiveResizeNotification object:nil queue:nil usingBlock:^(NSNotification *n) {
            if (g_taken && g_taken == n.object) g_win = g_taken;
            g_taken = nil;
        }];
    }
}

void macparts_follow_edges(uint64_t host) { macparts_follow_window(macparts_window(host)); }
