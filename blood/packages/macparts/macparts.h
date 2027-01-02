#import <AppKit/AppKit.h>
#include <stdint.h>

// From Blood's macOS shell.
void *blood_mac_nswindow(uint64_t host);
uint64_t blood_ui_post_event(uint64_t host, uint64_t kind, uint64_t mods, int64_t a, int64_t b);
float blood_ui_ui_scale(uint64_t host);

/// Queues an event for macparts_next and wakes the window. Fields are sent NUL separated. Main thread only.
void macparts_push(uint64_t host, NSArray<NSString *> *fields);

static inline NSWindow *macparts_window(uint64_t host) { return (__bridge NSWindow *)blood_mac_nswindow(host); }

void macparts_hold_window(NSWindow *win, double left, double middle);
void macparts_follow_window(NSWindow *win);
