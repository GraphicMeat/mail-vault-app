// What a Mac expects of an app, as MailVault does it: its items in the menus, and word of a click in the Dock.
#import "macparts.h"

@interface MacpartsApp : NSObject
@property uint64_t host;
@end

@implementation MacpartsApp
- (void)pick:(NSMenuItem *)item { macparts_push(self.host, @[@"menu", item.identifier]); }
- (void)reopen:(NSAppleEventDescriptor *)event reply:(NSAppleEventDescriptor *)reply { macparts_push(self.host, @[@"menu", @"reopen"]); }
@end

static MacpartsApp *g_app;

static void insert(NSMenu *menu, NSArray<NSString *> *ids, NSDictionary<NSString *, NSString *> *keys, NSInteger at) {
    for (NSString *id in ids) {
        if (!id.length) { [menu insertItem:NSMenuItem.separatorItem atIndex:at++]; continue; }
        NSMenuItem *i = [[NSMenuItem alloc] initWithTitle:id action:@selector(pick:) keyEquivalent:keys[id] ?: @""];
        i.identifier = id;
        i.target = g_app;
        [menu insertItem:i atIndex:at++];
    }
}
static NSMenu *add(NSMenu *bar, NSString *title, NSString *id) {
    NSMenuItem *top = [NSMenuItem new];
    top.identifier = id;
    top.submenu = [[NSMenu alloc] initWithTitle:title];
    [bar addItem:top];
    return top.submenu;
}
static void name(NSMenu *menu, NSDictionary<NSString *, NSString *> *words) {
    for (NSMenuItem *i in menu.itemArray) {
        NSString *word = i.identifier ? words[i.identifier] : nil;
        if (word) { i.title = word; i.submenu.title = word; }
        if (i.submenu) name(i.submenu, words);
    }
}

/// Puts the program's own items into the menus at its first call, and names them. `words`: an item's name and its text in turn, with a NUL after each.
void macparts_app_menu(uint64_t host, const uint8_t *words, size_t len) {
    if (!macparts_window(host)) return;
    NSMenu *bar = NSApp.mainMenu;
    if (!g_app) {
        g_app = [MacpartsApp new];
        g_app.host = host;
        [NSAppleEventManager.sharedAppleEventManager setEventHandler:g_app andSelector:@selector(reopen:reply:)
            forEventClass:kCoreEventClass andEventID:kAEReopenApplication];
        NSMenu *own = bar.itemArray.firstObject.submenu, *view = nil;
        // Blood names the menus, not the items that hold them.
        for (NSMenuItem *i in bar.itemArray) if ([i.submenu.title isEqualToString:@"View"]) view = i.submenu;
        if (!own) return;
        NSString *app = NSBundle.mainBundle.infoDictionary[@"CFBundleName"] ?: NSProcessInfo.processInfo.processName;
        insert(own, @[@"", @"open_settings", @"report_bug", @""], @{@"open_settings": @","}, 0);
        [own insertItemWithTitle:[@"About " stringByAppendingString:app] action:@selector(orderFrontStandardAboutPanel:) keyEquivalent:@"" atIndex:0];
        if (view) insert(view, @[@"zoom_reset", @"zoom_in", @"zoom_out", @""], @{@"zoom_reset": @"0", @"zoom_in": @"=", @"zoom_out": @"-"}, 0);
        insert(add(bar, @"Help", nil), @[@"open_website", @"open_blog", @"open_more_apps", @"open_shortcuts"], @{@"open_shortcuts": @"/"}, 0);
        insert(add(bar, @"Logs", @"logs_submenu"), @[@"export_logs"], @{}, 0);
    }
    NSArray<NSString *> *all = [[[NSString alloc] initWithBytes:words length:len encoding:NSUTF8StringEncoding] componentsSeparatedByString:@"\0"];
    NSMutableDictionary *by = [NSMutableDictionary new];
    for (NSUInteger i = 0; i + 1 < all.count; i += 2) by[all[i]] = all[i + 1];
    name(bar, by);
}

/// 1: this window has the keyboard.
uint32_t macparts_in_front(uint64_t host) { NSWindow *win = macparts_window(host); return win && NSApp.keyWindow == win; }
