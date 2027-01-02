// The system's password field over a slot of the page. AppKit turns secure input on while it has the keyboard
// and off when it loses it, so it is always made to give the keyboard up before it is hidden or removed.
#import "macparts.h"

/// Holds the field and cuts it to what of the slot can be seen.
@interface MacpartsPassword : NSView <NSTextFieldDelegate>
@property uint64_t host;
@property uint32_t slot;
@property NSSecureTextField *field;
@end

static NSMutableDictionary<NSString *, MacpartsPassword *> *g_fields;

static NSString *key_of(uint64_t host, uint32_t slot) { return [NSString stringWithFormat:@"%llu/%u", host, slot]; }

@implementation MacpartsPassword
- (BOOL)isFlipped { return YES; }
- (void)tell:(NSString *)what {
    macparts_push(self.host, @[@"password", [NSString stringWithFormat:@"%u", self.slot], what]);
}
- (void)controlTextDidChange:(NSNotification *)n { [self tell:@"changed"]; }
- (BOOL)control:(NSControl *)control textView:(NSTextView *)text doCommandBySelector:(SEL)command {
    if (command == @selector(insertNewline:)) { [self tell:@"submit"]; return YES; }
    if (command == @selector(cancelOperation:)) { [self tell:@"cancel"]; return YES; }
    return NO;
}
/// Gives the keyboard back to the page, if the field has it.
- (void)leave {
    NSResponder *first = self.window.firstResponder;
    if (![first isKindOfClass:NSView.class] || ![(NSView *)first isDescendantOf:self]) return;
    NSView *page = nil;
    Class metal = NSClassFromString(@"UiMetalView");
    for (NSView *v in self.window.contentView.subviews) if (metal && [v isKindOfClass:metal]) page = v;
    [self.window makeFirstResponder:page];
}
- (void)closing:(NSNotification *)n { [self leave]; }
@end

void macparts_password_open(uint64_t host, uint32_t slot) {
    NSWindow *win = macparts_window(host);
    if (!win) return;
    if (!g_fields) g_fields = [NSMutableDictionary new];
    if (g_fields[key_of(host, slot)]) return;
    MacpartsPassword *box = [[MacpartsPassword alloc] initWithFrame:NSZeroRect];
    box.host = host;
    box.slot = slot;
    box.clipsToBounds = YES;
    box.hidden = YES;
    box.field = [[NSSecureTextField alloc] initWithFrame:NSZeroRect];
    box.field.delegate = box;
    [box addSubview:box.field];
    [win.contentView addSubview:box positioned:NSWindowAbove relativeTo:nil];
    [NSNotificationCenter.defaultCenter addObserver:box selector:@selector(closing:) name:NSWindowWillCloseNotification object:win];
    g_fields[key_of(host, slot)] = box;
}

/// The slot and what clips it, in the page's points from the top left.
void macparts_password_place(uint64_t host, uint32_t slot, double x, double y, double w, double h,
                             double cx, double cy, double cw, double ch, uint32_t visible) {
    MacpartsPassword *box = g_fields[key_of(host, slot)];
    NSView *content = box.superview;
    if (!content) return;
    double s = blood_ui_ui_scale(host);
    NSRect whole = NSMakeRect(x * s, y * s, w * s, h * s);
    NSRect seen = NSIntersectionRect(whole, NSMakeRect(cx * s, cy * s, cw * s, ch * s));
    if (!visible || NSIsEmptyRect(seen)) {
        [box leave];
        box.hidden = YES;
        return;
    }
    NSRect frame = seen;
    if (!content.isFlipped) frame.origin.y = NSHeight(content.bounds) - NSMaxY(seen);
    if (!NSEqualRects(box.frame, frame)) box.frame = frame;
    NSRect inner = NSMakeRect(NSMinX(whole) - NSMinX(seen), NSMinY(whole) - NSMinY(seen), NSWidth(whole), NSHeight(whole));
    if (!NSEqualRects(box.field.frame, inner)) box.field.frame = inner;
    box.hidden = NO;
}

void macparts_password_focus(uint64_t host, uint32_t slot) {
    MacpartsPassword *box = g_fields[key_of(host, slot)];
    if (box && !box.hidden) [box.window makeFirstResponder:box.field];
}

/// The length of the typed text in bytes; copied into `out` only if it fits. The field's own copy cannot be wiped.
uint64_t macparts_password_read(uint64_t host, uint32_t slot, uint8_t *out, size_t cap) {
    NSData *bytes = [g_fields[key_of(host, slot)].field.stringValue dataUsingEncoding:NSUTF8StringEncoding];
    if (bytes.length && bytes.length <= cap) memcpy(out, bytes.bytes, bytes.length);
    return bytes.length;
}

void macparts_password_close(uint64_t host, uint32_t slot) {
    MacpartsPassword *box = g_fields[key_of(host, slot)];
    if (!box) return;
    [box leave];
    box.field.stringValue = @"";
    [NSNotificationCenter.defaultCenter removeObserver:box];
    [box removeFromSuperview];
    [g_fields removeObjectForKey:key_of(host, slot)];
}
