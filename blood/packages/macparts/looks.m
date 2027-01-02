// Says whether the Mac is dark and whether Reduce Motion is on, at once and after every change.
#import "macparts.h"

@interface MacpartsLooks : NSObject
@property uint64_t host;
@end

@implementation MacpartsLooks { NSString *_look, *_motion; }
- (void)tell {
    // The application's appearance, not a window's: a window may be given its own theme.
    NSString *name = [NSApp.effectiveAppearance bestMatchFromAppearancesWithNames:@[NSAppearanceNameAqua, NSAppearanceNameDarkAqua]];
    NSString *look = [name isEqualToString:NSAppearanceNameDarkAqua] ? @"dark" : @"light";
    NSString *motion = NSWorkspace.sharedWorkspace.accessibilityDisplayShouldReduceMotion ? @"reduced" : @"full";
    if (![look isEqualToString:_look]) macparts_push(self.host, @[@"appearance", _look = look]);
    if (![motion isEqualToString:_motion]) macparts_push(self.host, @[@"motion", _motion = motion]);
}
- (void)observeValueForKeyPath:(NSString *)path ofObject:(id)object change:(NSDictionary *)change context:(void *)context { [self tell]; }
- (void)changed:(NSNotification *)n { [self tell]; }
@end

void macparts_watch_looks(uint64_t host) {
    static NSMutableArray *watchers;
    if (!watchers) watchers = [NSMutableArray new];
    MacpartsLooks *w = [MacpartsLooks new];
    w.host = host;
    [watchers addObject:w];
    [NSApp addObserver:w forKeyPath:@"effectiveAppearance" options:0 context:NULL];
    [NSWorkspace.sharedWorkspace.notificationCenter addObserver:w selector:@selector(changed:)
        name:NSWorkspaceAccessibilityDisplayOptionsDidChangeNotification object:nil];
    [w tell];
}
