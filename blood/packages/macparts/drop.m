// Takes files dropped on the window and gives their paths. A clear view over the whole window that lets every
// click through, so only drags reach it. Files only: a promise (a picture dragged out of Photos) is not taken.
#import "macparts.h"

@interface MacpartsDrop : NSView
@property uint64_t host;
@end

static NSArray<NSURL *> *files_of(id<NSDraggingInfo> drag) {
    // A file dragged out by this program is not dropped back into it.
    id source = drag.draggingSource;
    if (source && [NSStringFromClass([source class]) hasPrefix:@"Macparts"]) return @[];
    return [drag.draggingPasteboard readObjectsForClasses:@[NSURL.class] options:@{NSPasteboardURLReadingFileURLsOnlyKey: @YES}] ?: @[];
}

@implementation MacpartsDrop
- (NSView *)hitTest:(NSPoint)point { return nil; }
- (NSDragOperation)draggingEntered:(id<NSDraggingInfo>)drag {
    if (!files_of(drag).count) return NSDragOperationNone;
    macparts_push(self.host, @[@"over", @"in"]);
    return NSDragOperationCopy;
}
- (void)draggingExited:(id<NSDraggingInfo>)drag { macparts_push(self.host, @[@"over", @"out"]); }
- (BOOL)performDragOperation:(id<NSDraggingInfo>)drag {
    NSMutableArray *fields = [NSMutableArray arrayWithObject:@"drop"];
    for (NSURL *url in files_of(drag)) [fields addObject:url.path];
    macparts_push(self.host, @[@"over", @"out"]);
    if (fields.count < 2) return NO;
    macparts_push(self.host, fields);
    return YES;
}
@end

void macparts_accept_drops(uint64_t host) {
    NSView *content = macparts_window(host).contentView;
    if (!content) return;
    for (NSView *v in content.subviews) if ([v isKindOfClass:MacpartsDrop.class]) return;
    MacpartsDrop *view = [[MacpartsDrop alloc] initWithFrame:content.bounds];
    view.host = host;
    view.autoresizingMask = NSViewWidthSizable | NSViewHeightSizable;
    [view registerForDraggedTypes:@[NSPasteboardTypeFileURL]];
    [content addSubview:view positioned:NSWindowAbove relativeTo:nil];
}
