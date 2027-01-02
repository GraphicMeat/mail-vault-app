#import "webview.h"
#import <AppKit/AppKit.h>
#import <QuartzCore/QuartzCore.h>
#import <WebKit/WebKit.h>

// From Blood's own Mac shell.
void *blood_mac_nswindow(uint64_t host);
uint64_t blood_ui_post_event(uint64_t host, uint64_t kind, uint64_t mods, int64_t a, int64_t b);
float blood_ui_ui_scale(uint64_t host);

// Blood reads kind 1 as a tick, which is enough to end its wait.
static const uint64_t TICK = 1;

// Every function here has an autorelease pool: Blood's loop has none, and a closed view would live on with its page's process.

@class WVSlot;

@interface WVPage : WKWebView
@property(weak) WVSlot *owner;
@end

// The clip: as big as the part of the slot that may be seen.
@interface WVClip : NSView
@property(weak) WVSlot *owner;
@end

@interface WVFlipped : NSView
@end

@interface WVSlot : NSObject <WKNavigationDelegate, WKUIDelegate, WKScriptMessageHandler>
@property uint64_t host;
@property uint32_t slot, flags;
@property BOOL over;
@property(strong) WVClip *clip;
@property(strong) WVFlipped *round;
@property(strong) WVPage *page;
@property bool loading; // our own load may pass once
@property(copy) NSString *pointed; // the link under the last right click
@property bool used;    // has shown a document
@property int axis;     // of the wheel gesture going on: 0 not known, 1 up and down, 2 sideways
@end

static NSMutableDictionary<NSNumber *, NSMutableDictionary<NSNumber *, WVSlot *> *> *g_slots;
static NSMutableDictionary<NSNumber *, NSMutableArray<NSData *> *> *g_events;

static WVSlot *find(uint64_t host, uint32_t slot) { return g_slots[@(host)][@(slot)]; }

static void tell(WVSlot *s, NSDictionary *event) {
    if (!s) return;
    NSMutableDictionary *all = [event mutableCopy];
    all[@"slot"] = @(s.slot);
    // A page can post what JSON has no word for, such as NaN or a date.
    if (![NSJSONSerialization isValidJSONObject:all]) return;
    NSData *json = [NSJSONSerialization dataWithJSONObject:all options:0 error:nil];
    if (!json) return;
    if (!g_events) g_events = [NSMutableDictionary new];
    if (!g_events[@(s.host)]) g_events[@(s.host)] = [NSMutableArray new];
    [g_events[@(s.host)] addObject:json];
    blood_ui_post_event(s.host, TICK, 0, 0, 0);
}

static NSView *metal_view(NSView *content) {
    for (NSView *v in content.subviews) if ([v isKindOfClass:NSClassFromString(@"UiMetalView")]) return v;
    return nil;
}

@implementation WVFlipped
- (BOOL)isFlipped { return YES; }
@end

@implementation WVClip
- (BOOL)isFlipped { return YES; }
// Keys the page did not use come up the responder chain to here.
- (void)keyDown:(NSEvent *)e {
    NSUInteger m = e.modifierFlags;
    uint32_t mods = (m & NSEventModifierFlagShift ? 1 : 0) | (m & NSEventModifierFlagControl ? 2 : 0) |
                    (m & NSEventModifierFlagOption ? 4 : 0) | (m & NSEventModifierFlagCommand ? 8 : 0);
    tell(self.owner, @{@"kind": @"key", @"key": e.charactersIgnoringModifiers ?: @"", @"code": @(e.keyCode), @"mods": @(mods)});
}
@end

@implementation WVPage
// "Open Link" and its like would go to the server too. The address goes out instead, and what loads by itself is not offered.
- (void)willOpenMenu:(NSMenu *)menu withEvent:(NSEvent *)e {
    [super willOpenMenu:menu withEvent:e];
    for (NSMenuItem *i in menu.itemArray.copy) {
        NSString *id = i.identifier;
        if ([id isEqual:@"WKMenuItemIdentifierOpenLink"]) {
            i.target = self;
            i.action = @selector(openPointed:);
        } else if ([@[@"WKMenuItemIdentifierOpenLinkInNewWindow", @"WKMenuItemIdentifierDownloadLinkedFile"] containsObject:id]) [menu removeItem:i];
    }
}
- (void)openPointed:(id)from {
    if (self.owner.pointed.length) tell(self.owner, @{@"kind": @"link", @"url": self.owner.pointed, @"click": @YES});
}

- (void)scrollWheel:(NSEvent *)e {
    WVSlot *s = self.owner;
    if (!(s.flags & WEBVIEW_WHEEL_OUT)) return [super scrollWheel:e];
    // One gesture keeps the way it began, so a page that pans sideways does not wobble.
    bool gesture = e.phase != NSEventPhaseNone || e.momentumPhase != NSEventPhaseNone;
    if (!gesture || (e.phase & (NSEventPhaseBegan | NSEventPhaseMayBegin))) s.axis = 0;
    double dx = e.scrollingDeltaX, dy = e.scrollingDeltaY;
    if (s.axis == 0 && (dx != 0 || dy != 0)) s.axis = fabs(dx) > fabs(dy) ? 2 : 1;
    if (s.axis == 2) return [super scrollWheel:e];
    // A wheel with notches counts lines; Blood takes 40 points for one.
    if (!e.hasPreciseScrollingDeltas) dy *= 40;
    tell(s, @{@"kind": @"wheel", @"dy": @(-dy / blood_ui_ui_scale(s.host)), @"phase": @(e.phase), @"momentum": @(e.momentumPhase)});
}
@end

// Refusing a navigation is too late: WebKit connects to a link's server as soon as the click asks for it, before it asks us.
// So the click ends here, in a world of its own that the page cannot see or reach, in every frame, before the page's scripts.
// Links that are edited are left alone: a click there only moves the cursor.
static NSString *const LINKS = @"(() => {"
    "const tell = (m) => webkit.messageHandlers.webviewLinks.postMessage(m);"
    "const stop = (e) => { e.preventDefault(); e.stopImmediatePropagation(); };"
    "const link = (e) => e.composedPath().find((n) => n instanceof Element && /^(a|area)$/i.test(n.localName)"
    "  && (n.hasAttribute('href') || n.hasAttributeNS('http://www.w3.org/1999/xlink', 'href')));"
    // By attribute: in a drawing .href is an object.
    "const raw = (a) => (a.getAttribute('href') ?? a.getAttributeNS('http://www.w3.org/1999/xlink', 'href')).trim();"
    "const full = (text) => { try { return new URL(text, document.baseURI).href; } catch { return text; } };"
    "const click = (e) => {"
    "  const a = e.button < 2 + (e.type === 'auxclick') && link(e);"
    "  if (!a || a.isContentEditable || (e.type === 'auxclick' && e.button !== 1)) return;"
    "  const to = raw(a);"
    "  if (/^javascript:/i.test(to)) return;" // the page's own, under the page's policy
    "  stop(e);"
    "  if (!to.startsWith('#')) return tell({ url: full(to), click: e.isTrusted });"
    "  const id = to.slice(1), find = (x) => Document.prototype.getElementById.call(document, x);"
    "  let at = find(id); try { at ??= find(decodeURIComponent(id)); } catch {}"
    "  at ??= Array.from(Document.prototype.querySelectorAll.call(document, 'a[name]')).find((n) => n.getAttribute('name') === id);"
    "  if (at) Element.prototype.scrollIntoView.call(at);"
    "};"
    "addEventListener('click', click, true);"
    "addEventListener('auxclick', click, true);"
    "addEventListener('contextmenu', (e) => { const a = link(e); tell({ pointed: a && !raw(a).startsWith('#') ? full(raw(a)) : '' }); }, true);"
    "addEventListener('submit', (e) => {"
    "  const to = e.submitter?.getAttribute('formaction') ?? e.target.getAttribute('action') ?? '';"
    "  if (/^javascript:/i.test(to.trim())) return; stop(e); tell({ url: full(to), click: false });"
    "}, true);"
    "})()";

@implementation WVSlot
- (void)webView:(WKWebView *)view decidePolicyForNavigationAction:(WKNavigationAction *)action
    decisionHandler:(void (^)(WKNavigationActionPolicy))decide {
    NSString *url = action.request.URL.absoluteString ?: @"";
    bool inner = action.targetFrame && !action.targetFrame.isMainFrame;
    if (inner && [url isEqualToString:@"about:srcdoc"]) return decide(WKNavigationActionPolicyAllow);
    if (!inner && self.loading && [url isEqualToString:@"about:blank"]) {
        self.loading = false;
        return decide(WKNavigationActionPolicyAllow);
    }
    decide(WKNavigationActionPolicyCancel);
    [self refused:action];
}

- (WKWebView *)webView:(WKWebView *)view createWebViewWithConfiguration:(WKWebViewConfiguration *)c
    forNavigationAction:(WKNavigationAction *)action windowFeatures:(WKWindowFeatures *)f {
    [self refused:action];
    return nil;
}

- (void)refused:(WKNavigationAction *)action {
    // "click" is false for what the page did by itself, a meta refresh for one: nothing to open.
    tell(self, @{@"kind": @"link", @"url": action.request.URL.absoluteString ?: @"",
                 @"click": @(action.navigationType == WKNavigationTypeLinkActivated)});
}

- (void)webView:(WKWebView *)view didFinishNavigation:(WKNavigation *)n { tell(self, @{@"kind": @"loaded"}); }

- (void)webViewWebContentProcessDidTerminate:(WKWebView *)view { tell(self, @{@"kind": @"gone"}); }

- (void)userContentController:(WKUserContentController *)c didReceiveScriptMessage:(WKScriptMessage *)m {
    if ([m.name isEqual:@"webviewLinks"]) {
        NSString *to = m.body[@"pointed"];
        if (to) self.pointed = to;
        else tell(self, @{@"kind": @"link", @"url": m.body[@"url"] ?: @"", @"click": m.body[@"click"] ?: @NO});
        return;
    }
    // A frame inside the page is somebody else's.
    if (m.frameInfo.isMainFrame) tell(self, @{@"kind": @"message", @"body": m.body ?: NSNull.null});
}
@end

/// A view with a store of its own for cookies, cache and the rest, in memory only. A store lasts as long as its view, so
/// every document gets a new view: a sender must not see that one reader opened two mails.
static void new_page(WVSlot *s) {
    WKWebViewConfiguration *c = [WKWebViewConfiguration new];
    c.websiteDataStore = WKWebsiteDataStore.nonPersistentDataStore;
    [c.userContentController addScriptMessageHandler:s name:@"host"];
    [c.userContentController addScriptMessageHandler:s contentWorld:WKContentWorld.defaultClientWorld name:@"webviewLinks"];
    [c.userContentController addUserScript:[[WKUserScript alloc] initWithSource:LINKS injectionTime:WKUserScriptInjectionTimeAtDocumentStart
        forMainFrameOnly:NO inContentWorld:WKContentWorld.defaultClientWorld]];
    s.page = [[WVPage alloc] initWithFrame:s.round.bounds configuration:c];
    s.page.owner = s;
    s.page.navigationDelegate = s;
    s.page.UIDelegate = s;
    s.page.autoresizingMask = NSViewWidthSizable | NSViewHeightSizable;
    s.page.allowsLinkPreview = NO; // a hard press would load the link
    s.pointed = nil;
    [s.page setValue:@NO forKey:@"drawsBackground"]; // Blood's own ground shows until the page does
    [s.round addSubview:s.page];
    s.used = false;
}

/// True when the page had the keyboard.
static bool end_page(WVSlot *s) {
    NSWindow *win = s.clip.window;
    bool keys = [win.firstResponder isKindOfClass:NSView.class] && [(NSView *)win.firstResponder isDescendantOf:s.clip];
    if (keys) [win makeFirstResponder:metal_view(win.contentView)];
    [s.page.configuration.userContentController removeAllScriptMessageHandlers];
    s.page.navigationDelegate = nil;
    s.page.UIDelegate = nil;
    s.page.owner = nil;
    [s.page stopLoading];
    [s.page removeFromSuperview];
    s.page = nil;
    // What it said and nobody has read yet would be taken for the next page's.
    NSNumber *slot = @(s.slot);
    [g_events[@(s.host)] filterUsingPredicate:[NSPredicate predicateWithBlock:^BOOL(NSData *e, id b) {
        return ![[NSJSONSerialization JSONObjectWithData:e options:0 error:nil][@"slot"] isEqual:slot];
    }]];
    return keys;
}

uint32_t webview_open(uint64_t host, uint32_t slot, uint32_t flags) {
    @autoreleasepool {
        if (find(host, slot)) return 1;
        NSWindow *win = (__bridge NSWindow *)blood_mac_nswindow(host);
        NSView *metal = metal_view(win.contentView);
        if (!metal) return 0;

        WVSlot *s = [WVSlot new];
        s.host = host;
        s.slot = slot;
        s.flags = flags;
        s.clip = [WVClip new];
        s.clip.owner = s;
        s.clip.wantsLayer = YES;
        s.clip.layer.masksToBounds = YES;
        s.clip.hidden = YES;
        s.round = [WVFlipped new];
        s.round.wantsLayer = YES;
        s.round.layer.masksToBounds = YES;
        new_page(s);
        [s.clip addSubview:s.round];
        // Right above Blood's own picture, so an open menu stays on top.
        [win.contentView addSubview:s.clip positioned:NSWindowAbove relativeTo:metal];

        if (!g_slots) g_slots = [NSMutableDictionary new];
        if (!g_slots[@(host)]) g_slots[@(host)] = [NSMutableDictionary new];
        g_slots[@(host)][@(slot)] = s;
        return 1;
    }
}

void webview_close(uint64_t host, uint32_t slot) {
    @autoreleasepool {
        WVSlot *s = find(host, slot);
        if (!s) return;
        end_page(s);
        [s.clip removeFromSuperview];
        [g_slots[@(host)] removeObjectForKey:@(slot)];
    }
}

void webview_place(uint64_t host, uint32_t slot, const float r[4], const float c[4], const float q[4], uint32_t visible, float alpha) {
    @autoreleasepool {
        WVSlot *s = find(host, slot);
        NSView *content = s.clip.superview, *metal = metal_view(content);
        if (!metal) return;
        // Blood counts in its own points: a zoomed window has more or fewer of the screen's. The page is zoomed along, so what it counts stays Blood's.
        CGFloat k = blood_ui_ui_scale(host);
        if (s.page.pageZoom != k) s.page.pageZoom = k;
        NSRect all = NSMakeRect(r[0] * k, r[1] * k, r[2] * k, r[3] * k);
        if (!visible) {
            s.clip.hidden = YES;
            // Out of sight it can still get its size, so that the page is laid out before it is seen.
            if (all.size.width > 0 && !NSEqualSizes(s.round.frame.size, all.size)) [s.round setFrameSize:all.size];
            return;
        }
        NSRect seen = c[2] > 0 && c[3] > 0 ? NSIntersectionRect(all, NSMakeRect(c[0] * k, c[1] * k, c[2] * k, c[3] * k)) : all;
        // No transaction of our own: it would show the move at once, a frame ahead of the picture Blood is about to present.
        // Left open, this goes out with that picture. (A view's own layer does not animate by itself.)
        s.clip.frame = [metal convertRect:seen toView:content];
        s.round.frame = NSOffsetRect(all, -seen.origin.x, -seen.origin.y);
        // One radius for the corners that have any: a layer knows no more without a mask.
        CGFloat most = MAX(MAX(q[0], q[1]), MAX(q[2], q[3])) * k;
        s.round.layer.cornerRadius = most;
        // These names count from the bottom, and the view is flipped.
        s.round.layer.maskedCorners = (q[0] > 0 ? kCALayerMinXMinYCorner : 0) | (q[1] > 0 ? kCALayerMaxXMinYCorner : 0) |
                                      (q[2] > 0 ? kCALayerMaxXMaxYCorner : 0) | (q[3] > 0 ? kCALayerMinXMaxYCorner : 0);
        // Blood draws overlays (sheets, dialogs) in a view of their own above all pages: a page in one goes above that view.
        if (s.over != (visible == 2)) {
            s.over = visible == 2;
            NSView *under = metal;
            if (s.over) for (NSView *v in content.subviews) if ([v isKindOfClass:NSClassFromString(@"UiOverlayMetalView")]) under = v;
            [content addSubview:s.clip positioned:NSWindowAbove relativeTo:under];
        }
        s.clip.alphaValue = alpha;
        s.clip.hidden = NO;
    }
}

// A page without a policy of its own gets this one: its own scripts and styles, and nothing from outside.
static NSString *const CLOSED = @"<meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval'; "
    "style-src 'unsafe-inline'; img-src data: blob:; media-src data: blob:; font-src data: blob:; form-action 'none'; base-uri 'none'\">";

static NSString *with_policy(NSString *html) {
    NSUInteger end = [html rangeOfString:@"<body" options:NSCaseInsensitiveSearch].location;
    NSRange head = NSMakeRange(0, end == NSNotFound ? html.length : end);
    if ([html rangeOfString:@"Content-Security-Policy" options:NSCaseInsensitiveSearch range:head].length) return html;
    // Before everything but the doctype. The parser opens the head for it.
    NSRange type = [html rangeOfString:@"^\\s*<!doctype[^>]*>" options:NSCaseInsensitiveSearch | NSRegularExpressionSearch];
    return [html stringByReplacingCharactersInRange:NSMakeRange(type.length ? NSMaxRange(type) : 0, 0) withString:CLOSED];
}

static NSString *text(const uint8_t *p, uint64_t len) {
    return [[NSString alloc] initWithBytes:p length:len encoding:NSUTF8StringEncoding] ?: @"";
}

void webview_ground(uint64_t host, uint32_t slot, uint32_t rgb) {
    @autoreleasepool {
        WVSlot *s = find(host, slot);
        if (s) s.round.layer.backgroundColor = [NSColor colorWithSRGBRed:(rgb >> 16 & 255) / 255.0 green:(rgb >> 8 & 255) / 255.0 blue:(rgb & 255) / 255.0 alpha:1].CGColor;
    }
}

void webview_load(uint64_t host, uint32_t slot, const uint8_t *html, uint64_t len) {
    @autoreleasepool {
        WVSlot *s = find(host, slot);
        if (!s) return;
        if (s.used) {
            bool keys = end_page(s);
            new_page(s);
            if (keys) [s.clip.window makeFirstResponder:s.page];
        }
        s.used = true;
        s.loading = true;
        [s.page loadHTMLString:with_policy(text(html, len)) baseURL:nil];
    }
}

void webview_eval(uint64_t host, uint32_t slot, const uint8_t *js, uint64_t len) {
    @autoreleasepool {
        [find(host, slot).page evaluateJavaScript:text(js, len) completionHandler:nil];
    }
}

void webview_focus(uint64_t host, uint32_t slot, uint32_t on) {
    WVSlot *s = find(host, slot);
    NSWindow *win = s.clip.window;
    if (!win) return;
    NSView *to = on ? (NSView *)s.page : metal_view(win.contentView);
    if (win.firstResponder != to) [win makeFirstResponder:to];
}

uint64_t webview_next(uint64_t host, uint8_t *buf, uint64_t cap) {
    @autoreleasepool {
        NSMutableArray<NSData *> *all = g_events[@(host)];
        NSData *first = all.firstObject;
        if (!first) return 0;
        if (first.length <= cap) {
            memcpy(buf, first.bytes, first.length);
            [all removeObjectAtIndex:0];
        }
        return first.length;
    }
}
