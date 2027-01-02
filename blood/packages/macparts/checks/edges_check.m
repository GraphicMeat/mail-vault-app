// On a Mac: clang -fobjc-arc -framework AppKit packages/macparts/checks/edges_check.m packages/macparts/edges.m -o /tmp/edges_check && /tmp/edges_check
// Drags a window by each edge and corner: the right sides must move, and the program's loop must see each step.
// EDGES_OFF=1 leaves it to AppKit (the steps must fail). AppKit's own corners reach 13 points along an edge and not 17;
// from there it starts nothing at all for a while on the upper and lower edge.
#import "../macparts.h"

void *blood_mac_nswindow(uint64_t host) { return NULL; }

static NSWindow *window(void) {
    NSWindow *w = [[NSWindow alloc] initWithContentRect:NSMakeRect(300, 300, 600, 400) styleMask:NSWindowStyleMaskTitled | NSWindowStyleMaskClosable
        | NSWindowStyleMaskMiniaturizable | NSWindowStyleMaskResizable | NSWindowStyleMaskFullSizeContentView backing:NSBackingStoreBuffered defer:NO];
    w.releasedWhenClosed = NO;
    w.contentMinSize = NSMakeSize(560, 360);
    return w;
}

static NSWindow *g_on;
static NSPoint g_at;
static void mouse(NSEventType type) {
    static NSInteger number;
    number += type == NSEventTypeLeftMouseDown;
    [NSApp postEvent:[NSEvent mouseEventWithType:type location:NSMakePoint(g_at.x - NSMinX(g_on.frame), g_at.y - NSMinY(g_on.frame)) modifierFlags:0
        timestamp:NSProcessInfo.processInfo.systemUptime windowNumber:g_on.windowNumber context:nil eventNumber:number clickCount:1 pressure:type != NSEventTypeLeftMouseUp] atStart:NO];
}

/// Drags from `at` by `x`, `y`, in ten steps a timer posts. Gives how many sizes the program's own loop saw.
static int drag(NSWindow *w, NSPoint at, double x, double y) {
    g_on = w, g_at = at;
    [w setFrame:NSMakeRect(300, 300, 600, 400) display:YES];
    [NSApp activateIgnoringOtherApps:YES];
    [w makeKeyAndOrderFront:nil];
    __block int step = 0, seen = 0;
    __block bool over = false;
    NSTimer *t = [NSTimer timerWithTimeInterval:0.008 repeats:YES block:^(NSTimer *me) {
        if (step == 0) mouse(NSEventTypeLeftMouseDown);
        else if (step <= 10) { g_at.x += x / 10, g_at.y += y / 10; mouse(NSEventTypeLeftMouseDragged); }
        else if (step == 12) mouse(NSEventTypeLeftMouseUp);
        else if (step > 14) { over = true; [me invalidate]; }
        step++;
    }];
    [NSRunLoop.currentRunLoop addTimer:t forMode:NSRunLoopCommonModes];
    NSSize last = w.frame.size;
    // Until the last event is through: what stays behind would go to the next drag.
    for (bool more = true; more || !over;) @autoreleasepool {
        NSEvent *e = [NSApp nextEventMatchingMask:NSEventMaskAny untilDate:[NSDate dateWithTimeIntervalSinceNow:0.004] inMode:NSDefaultRunLoopMode dequeue:YES];
        more = e != nil;
        if (e) [NSApp sendEvent:e];
        if (!NSEqualSizes(last, w.frame.size)) { seen++; last = w.frame.size; }
    }
    return seen;
}

int main(void) {
    setvbuf(stdout, NULL, _IONBF, 0);
    @autoreleasepool {
        [NSApplication sharedApplication];
        [NSApp setActivationPolicy:NSApplicationActivationPolicyRegular];
        [NSApp finishLaunching];
        NSWindow *w = window();
        if (!getenv("EDGES_OFF")) macparts_follow_window(w);
        drag(w, NSMakePoint(600, 500), 0, 0); // the first press only brings the program to the front
        int bad = 0;
        NSRect f = NSMakeRect(300, 300, 600, 400);
        for (int sx = -1; sx <= 1; sx++) for (int sy = -1; sy <= 1; sy++) {
            if (!sx && !sy) continue;
            // From the middle of an edge, and from ever further off a corner along both edges that meet there.
            bool corner = sx && sy;
            for (int off = 1; off <= (corner ? 21 : 1); off += 4) for (int way = 0; way < (corner ? 2 : 1); way++) {
                if (way && off > 13) continue;
                double inx = corner && way ? off : 1, iny = corner && !way ? off : 1;
                NSPoint at = NSMakePoint(sx < 0 ? NSMinX(f) + inx : sx > 0 ? NSMaxX(f) - inx : NSMidX(f), sy < 0 ? NSMinY(f) + iny : sy > 0 ? NSMaxY(f) - iny : NSMidY(f));
                int mx = corner && inx > 16 ? 0 : sx, my = corner && iny > 16 ? 0 : sy;
                // Outwards, and far enough inwards to meet the smallest size, which is 40 less.
                for (int by = -80; by <= 40; by += 120) {
                    int steps = 0, more = MAX(by, -40);
                    // Now and then AppKit does not take a posted press for the edge, with and without us.
                    for (int i = 0; i < 3 && !steps; i++) steps = drag(w, at, sx * by, sy * by);
                    NSRect want = NSMakeRect(300 - (mx < 0 ? more : 0), 300 - (my < 0 ? more : 0), 600 + (mx ? more : 0), 400 + (my ? more : 0));
                    bool right = NSEqualRects(want, w.frame) && steps >= 4;
                    bad += !right;
                    if (!right || off == 1) printf("%s side %2d,%2d, %2.0f,%2.0f from the corner, by %3d: %s, wanted %s, %d sizes seen\n", right ? "ok " : "BAD", sx, sy, inx, iny, by,
                        NSStringFromRect(w.frame).UTF8String, NSStringFromRect(want).UTF8String, steps);
                }
            }
        }
        // A window closed and made anew, as Settings is, may lie where the last one did.
        for (int i = 0; i < 6; i++) @autoreleasepool {
            [w close]; g_on = nil; w = nil;
            w = window();
            if (!getenv("EDGES_OFF")) macparts_follow_window(w);
            int steps = 0;
            for (int k = 0; k < 3 && !steps; k++) steps = drag(w, NSMakePoint(NSMaxX(f) - 1, NSMidY(f)), 80, 0);
            bool right = NSWidth(w.frame) == 680 && steps >= 4;
            bad += !right;
            printf("%s window %d at %p: %.0f wide, wanted 680, %d sizes seen\n", right ? "ok " : "BAD", i + 2, w, NSWidth(w.frame), steps);
        }
        printf("%d bad\n", bad);
        return bad != 0;
    }
}
