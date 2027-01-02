// Events wait here until the program takes them, so no AppKit callback ever calls into Blood.
#import "macparts.h"

/// A number Blood's router does not know: the event only wakes the loop.
#define MACPARTS_WAKE 0x4D50u

// Stand-ins so the package links on its own (its tests, a check without Blood's UI). Blood's shell, when
// linked in, replaces them: a weak definition gives way to a strong one.
__attribute__((weak)) void *blood_mac_nswindow(uint64_t host) { return NULL; }
__attribute__((weak)) uint64_t blood_ui_post_event(uint64_t host, uint64_t kind, uint64_t mods, int64_t a, int64_t b) { return 0; }
__attribute__((weak)) float blood_ui_ui_scale(uint64_t host) { return 1.0f; }

static NSMutableArray<NSArray *> *g_queue;

void macparts_push(uint64_t host, NSArray<NSString *> *fields) {
    if (!g_queue) g_queue = [NSMutableArray new];
    // Nobody is reading: drop the oldest instead of growing.
    if (g_queue.count >= 256) [g_queue removeObjectAtIndex:0];
    NSMutableData *bytes = [NSMutableData new];
    for (NSString *field in fields) {
        if (bytes.length) [bytes appendBytes:"" length:1];
        [bytes appendData:[field dataUsingEncoding:NSUTF8StringEncoding allowLossyConversion:YES]];
    }
    [g_queue addObject:@[@(host), bytes]];
    blood_ui_post_event(host, MACPARTS_WAKE, 0, 0, 0);
}

/// Copies the oldest event of this window into `out` and returns its length. 0: none.
/// More than `cap`: nothing copied, ask again with a larger buffer.
uint64_t macparts_next(uint64_t host, uint8_t *out, size_t cap) {
    for (NSUInteger i = 0; i < g_queue.count; i++) {
        if ([g_queue[i][0] unsignedLongLongValue] != host) continue;
        NSData *bytes = g_queue[i][1];
        if (bytes.length <= cap) {
            memcpy(out, bytes.bytes, bytes.length);
            [g_queue removeObjectAtIndex:i];
        }
        return bytes.length;
    }
    return 0;
}
