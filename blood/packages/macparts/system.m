// What the program asks of the Mac itself: programs that open a file, mail links, the login item, the Dock's icon, drives.
#import "macparts.h"
#import <ServiceManagement/ServiceManagement.h>

/// A link of the system that came before there was a window to tell, and the window to tell.
static NSMutableArray<NSString *> *g_links;
static uint64_t g_links_host;

static NSString *text(const uint8_t *bytes, size_t len) { return [[NSString alloc] initWithBytes:bytes length:len encoding:NSUTF8StringEncoding]; }
/// Of an order with this ticket; from any thread.
static void answer(uint64_t host, uint64_t ticket, NSString *what, NSString *why) {
    NSArray *fields = @[@"answer", [NSString stringWithFormat:@"%llu", ticket], what, why ?: @""];
    dispatch_async(dispatch_get_main_queue(), ^{ macparts_push(host, fields); });
}
static uint64_t copy(NSData *d, uint8_t *out, size_t cap) {
    if (d.length <= cap) memcpy(out, d.bytes, d.length);
    return d.length;
}
/// The app this program runs from; nil when it was started outside of one.
static NSURL *own_app(void) {
    NSBundle *b = NSBundle.mainBundle;
    return b.bundleIdentifier && [b.bundleURL.pathExtension isEqualToString:@"app"] ? b.bundleURL : nil;
}

// ---- Files ----

/// Opens `path` with the program at `with`, or with its own when that is empty. 0: there is no such file; otherwise an answer follows.
uint32_t macparts_open(uint64_t host, uint64_t ticket, const uint8_t *path, size_t path_len, const uint8_t *with, size_t with_len) {
    NSString *file = text(path, path_len), *program = text(with, with_len);
    BOOL folder = NO;
    if (!file.length || ![NSFileManager.defaultManager fileExistsAtPath:file isDirectory:&folder]) return 0;
    NSURL *url = [NSURL fileURLWithPath:file];
    // A folder such as com.mailvault.app would be started as a program: it is shown instead.
    if (folder && !program.length && [file.pathExtension caseInsensitiveCompare:@"app"] == NSOrderedSame) {
        [NSWorkspace.sharedWorkspace activateFileViewerSelectingURLs:@[url]];
        answer(host, ticket, @"ok", nil);
        return 1;
    }
    NSWorkspaceOpenConfiguration *how = [NSWorkspaceOpenConfiguration configuration];
    void (^done)(NSRunningApplication *, NSError *) = ^(NSRunningApplication *app, NSError *e) { answer(host, ticket, e ? @"failed" : @"ok", e.localizedDescription); };
    if (program.length) [NSWorkspace.sharedWorkspace openURLs:@[url] withApplicationAtURL:[NSURL fileURLWithPath:program] configuration:how completionHandler:done];
    else [NSWorkspace.sharedWorkspace openURL:url configuration:how completionHandler:done];
    return 1;
}

/// Name and path of each program that opens this file, with a NUL after each; its own program first.
uint64_t macparts_programs(const uint8_t *path, size_t path_len, uint8_t *out, size_t cap) {
    NSString *file = text(path, path_len);
    if (!file.length || ![NSFileManager.defaultManager fileExistsAtPath:file]) return 0;
    NSURL *url = [NSURL fileURLWithPath:file], *own = [NSWorkspace.sharedWorkspace URLForApplicationToOpenURL:url];
    NSMutableArray<NSURL *> *all = [[NSWorkspace.sharedWorkspace URLsForApplicationsToOpenURL:url] mutableCopy];
    if (own) { [all removeObject:own]; [all insertObject:own atIndex:0]; }
    NSMutableData *list = [NSMutableData new];
    for (NSURL *app in all) for (NSString *field in @[[NSFileManager.defaultManager displayNameAtPath:app.path], app.path]) {
        [list appendData:[field dataUsingEncoding:NSUTF8StringEncoding]];
        [list appendBytes:"" length:1];
    }
    return copy(list, out, cap);
}

// ---- Mail links ----

@interface MacpartsLinks : NSObject
@end
@implementation MacpartsLinks
- (void)take:(NSAppleEventDescriptor *)event with:(NSAppleEventDescriptor *)reply {
    NSString *url = [event paramDescriptorForKeyword:keyDirectObject].stringValue;
    if (!url.length) return;
    if (g_links_host) macparts_push(g_links_host, @[@"link", url]); else [g_links addObject:url];
}
- (void)listen:(NSNotification *)n {
    [NSAppleEventManager.sharedAppleEventManager setEventHandler:self andSelector:@selector(take:with:) forEventClass:kInternetEventClass andEventID:kAEGetURL];
}
@end

/// Before the first window: the link that started the program comes while the application finishes its launch.
void macparts_links_ready(void) {
    static MacpartsLinks *links;
    if (links) return;
    links = [MacpartsLinks new];
    g_links = [NSMutableArray new];
    for (NSNotificationName when in @[NSApplicationWillFinishLaunchingNotification, NSApplicationDidFinishLaunchingNotification])
        [NSNotificationCenter.defaultCenter addObserver:links selector:@selector(listen:) name:when object:nil];
}
/// From now on links go to this window's events, and those that waited too.
void macparts_links_to(uint64_t host) {
    g_links_host = host;
    for (NSString *url in g_links) macparts_push(host, @[@"link", url]);
    [g_links removeAllObjects];
}

/// 1: mail links open here, 2: this program can ask for that (it is an app).
static uint32_t mail_app(void) {
    NSURL *app = own_app();
    if (!app) return 0;
    NSURL *now = [NSWorkspace.sharedWorkspace URLForApplicationToOpenURL:[NSURL URLWithString:@"mailto:"]];
    NSString *other = now ? [NSBundle bundleWithURL:now].bundleIdentifier : nil;
    return 2 | (other && [other caseInsensitiveCompare:NSBundle.mainBundle.bundleIdentifier] == NSOrderedSame ? 1 : 0);
}
uint32_t macparts_mail_app(void) { return mail_app(); }
/// Asks the system to open mail links here. 0: can't; otherwise an answer follows, which says what is so then.
uint32_t macparts_mail_app_make(uint64_t host, uint64_t ticket) {
    NSURL *app = own_app();
    if (!app) return 0;
    void (^look)(void) = ^{ answer(host, ticket, mail_app() & 1 ? @"ok" : @"failed", nil); };
    [NSWorkspace.sharedWorkspace setDefaultApplicationAtURL:app toOpenURLsWithScheme:@"mailto" completionHandler:^(NSError *e) { dispatch_async(dispatch_get_main_queue(), look); }];
    // As today: five seconds, then the page says that macOS may still be asking. Of two answers the program takes the first.
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 5 * NSEC_PER_SEC), dispatch_get_main_queue(), look);
    return 1;
}

// ---- Presses ----

/// Tells of every press of the left button in this window, also those a control or a web view takes, until `on` is 0.
void macparts_watch_presses(uint64_t host, uint32_t on) {
    static id monitor;
    if (monitor) { [NSEvent removeMonitor:monitor]; monitor = nil; }
    if (!on) return;
    monitor = [NSEvent addLocalMonitorForEventsMatchingMask:NSEventMaskLeftMouseDown handler:^NSEvent *(NSEvent *e) {
        NSWindow *win = macparts_window(host);
        if (win && e.window == win) {
            double s = blood_ui_ui_scale(host);
            NSPoint p = e.locationInWindow;
            macparts_push(host, @[@"press", [NSString stringWithFormat:@"%ld", (long)(p.x / s)], [NSString stringWithFormat:@"%ld", (long)((NSHeight(win.contentView.frame) - p.y) / s)]]);
        }
        return e;
    }];
}

// ---- Login item, icon, drives ----

/// `set` 0 reads, 1 opens the app at login, 2 no longer. Gives 0: off, 1: on, 2: waits for the person's approval, 3: not in an app.
/// The system's reason for a refusal goes to `out`, its length to `why_len`.
uint32_t macparts_login_item(uint32_t set, uint64_t *why_len, size_t one, uint8_t *out, size_t cap) {
    if (one) why_len[0] = 0;
    if (!own_app()) return 3;
    SMAppService *me = SMAppService.mainAppService;
    BOOL on = me.status == SMAppServiceStatusEnabled || me.status == SMAppServiceStatusRequiresApproval;
    NSError *error = nil;
    if (set == 1 && !on) [me registerAndReturnError:&error];
    if (set == 2 && on) [me unregisterAndReturnError:&error];
    if (error && one) {
        uint64_t n = copy([[NSString stringWithFormat:@"%@ (%@, code %ld)", error.localizedDescription, error.domain, (long)error.code] dataUsingEncoding:NSUTF8StringEncoding], out, cap);
        why_len[0] = n <= cap ? n : 0;
    }
    return me.status == SMAppServiceStatusEnabled ? 1 : me.status == SMAppServiceStatusRequiresApproval ? 2 : 0;
}

/// The picture in the Dock while the program runs; the app on the disk stays as it is signed.
uint32_t macparts_app_icon(const uint8_t *bytes, size_t len) {
    NSImage *image = len ? [[NSImage alloc] initWithData:[NSData dataWithBytes:bytes length:len]] : nil;
    if (!image) return 0;
    NSApp.applicationIconImage = image;
    return 1;
}

/// Opens this app anew. The system starts its main program, which reads which interface is chosen. Waits 10 s at most.
uint32_t macparts_reopen(void) {
    NSURL *app = own_app();
    if (!app) return 0;
    NSWorkspaceOpenConfiguration *how = [NSWorkspaceOpenConfiguration configuration];
    how.createsNewApplicationInstance = YES;
    dispatch_semaphore_t done = dispatch_semaphore_create(0);
    __block uint32_t ok = 0;
    [NSWorkspace.sharedWorkspace openApplicationAtURL:app configuration:how completionHandler:^(NSRunningApplication *it, NSError *e) {
        ok = it && !e; dispatch_semaphore_signal(done);
    }];
    dispatch_semaphore_wait(done, dispatch_time(DISPATCH_TIME_NOW, 10 * NSEC_PER_SEC));
    return ok;
}

/// Unmounts the drive that holds `path`. 0: that is no drive one takes out; otherwise an answer follows.
uint32_t macparts_eject(uint64_t host, uint64_t ticket, const uint8_t *path, size_t path_len) {
    NSString *at = text(path, path_len);
    if (!at.length) return 0;
    NSURL *volume = nil;
    NSNumber *inside = nil;
    [[NSURL fileURLWithPath:at] getResourceValue:&volume forKey:NSURLVolumeURLKey error:nil];
    [volume getResourceValue:&inside forKey:NSURLVolumeIsInternalKey error:nil];
    if (!volume || [volume.path isEqualToString:@"/"] || inside.boolValue) return 0;
    dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
        NSError *e = nil;
        BOOL ok = [NSWorkspace.sharedWorkspace unmountAndEjectDeviceAtURL:volume error:&e];
        answer(host, ticket, ok ? @"ok" : @"failed", e.localizedDescription);
    });
    return 1;
}
