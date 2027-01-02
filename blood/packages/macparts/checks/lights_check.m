// On a Mac: clang -fobjc-arc -framework AppKit packages/macparts/checks/lights_check.m packages/macparts/lights.m -o /tmp/lights_check && /tmp/lights_check
// LIGHTS_OFF=1 leaves the buttons alone (every row must fail). LIGHTS_FULL=1 also goes to full screen and back.
#import "../macparts.h"

/// MailVault's own place for the buttons.
#define LIGHTS_MIDDLE 28.0
#define LIGHTS_LEFT 16.0

static NSWindow *g_win;
void *blood_mac_nswindow(uint64_t host) { return (__bridge void *)g_win; }

static int check(const char *when) {
    [g_win layoutIfNeeded];
    [g_win displayIfNeeded];
    [NSRunLoop.currentRunLoop runUntilDate:[NSDate dateWithTimeIntervalSinceNow:0.1]];
    int bad = 0;
    for (NSNumber *kind in @[@(NSWindowCloseButton), @(NSWindowMiniaturizeButton), @(NSWindowZoomButton)]) {
        NSButton *b = [g_win standardWindowButton:kind.integerValue];
        NSRect r = [b convertRect:b.bounds toView:nil];
        double middle = NSHeight(g_win.frame) - NSMidY(r);
        NSView *hit = [g_win.contentView.superview hitTest:NSMakePoint(NSMidX(r), NSMinY(r) + 2)];
        bool ok = fabs(middle - LIGHTS_MIDDLE) <= 0.5 && hit == b && (kind.integerValue != NSWindowCloseButton || fabs(NSMinX(r) - LIGHTS_LEFT) < 0.5);
        printf("%s %s: x %.1f to %.1f, middle %.1f, takes clicks %s\n", ok ? "ok " : "BAD", when, NSMinX(r), NSMaxX(r), middle, hit == b ? "yes" : "no");
        bad += !ok;
    }
    return bad;
}

/// Runs the application's events until the notification arrives, at most 10 seconds.
static int full_screen(NSNotificationName done) {
    __block bool seen = false;
    id token = [NSNotificationCenter.defaultCenter addObserverForName:done object:g_win queue:nil usingBlock:^(NSNotification *n) { seen = true; }];
    NSDate *start = NSDate.date;
    [g_win toggleFullScreen:nil];
    while (!seen && -start.timeIntervalSinceNow < 10) {
        @autoreleasepool {
            NSEvent *e = [NSApp nextEventMatchingMask:NSEventMaskAny untilDate:[NSDate dateWithTimeIntervalSinceNow:0.05] inMode:NSDefaultRunLoopMode dequeue:YES];
            if (e) [NSApp sendEvent:e];
        }
    }
    [NSNotificationCenter.defaultCenter removeObserver:token];
    printf("%s %s after %.1f s\n", seen ? "ok " : "BAD", done.UTF8String, -start.timeIntervalSinceNow);
    return !seen;
}

int main(void) {
    setvbuf(stdout, NULL, _IONBF, 0);
    @autoreleasepool {
        [NSApplication sharedApplication];
        NSWindowStyleMask mask = NSWindowStyleMaskTitled | NSWindowStyleMaskClosable | NSWindowStyleMaskMiniaturizable |
                                 NSWindowStyleMaskResizable | NSWindowStyleMaskFullSizeContentView;
        g_win = [[NSWindow alloc] initWithContentRect:NSMakeRect(0, 0, 1440, 900) styleMask:mask backing:NSBackingStoreBuffered defer:NO];
        g_win.releasedWhenClosed = NO;
        g_win.titlebarAppearsTransparent = YES;
        g_win.titleVisibility = NSWindowTitleHidden;
        if (getenv("LIGHTS_OFF") == NULL) macparts_hold_window(g_win, LIGHTS_LEFT, LIGHTS_MIDDLE);
        int bad = check("open");
        [g_win setFrame:NSMakeRect(0, 0, 900, 620) display:YES];
        bad += check("after a resize");
        g_win.appearance = [NSAppearance appearanceNamed:NSAppearanceNameDarkAqua];
        bad += check("after a theme change");
        g_win.title = @"Another title";
        bad += check("after a title change");
        [g_win setFrame:NSMakeRect(0, 0, 1200, 800) display:YES];
        bad += check("after another resize");
        if (getenv("LIGHTS_FULL")) {
            [NSApp setActivationPolicy:NSApplicationActivationPolicyRegular];
            [NSApp finishLaunching];
            g_win.collectionBehavior = NSWindowCollectionBehaviorFullScreenPrimary;
            [g_win makeKeyAndOrderFront:nil];
            [NSApp activateIgnoringOtherApps:YES];
            bad += full_screen(NSWindowDidEnterFullScreenNotification);
            printf("    in full screen: style says %s\n", g_win.styleMask & NSWindowStyleMaskFullScreen ? "full screen" : "not full screen");
            bad += full_screen(NSWindowDidExitFullScreenNotification);
            bad += check("after full screen and back");
        }
        return bad ? 1 : 0;
    }
}
