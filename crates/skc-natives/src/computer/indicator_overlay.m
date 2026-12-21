// AppKit nonactivating click-through overlay helper for ⑩ (macOS).
//
// Runs ONLY inside the dedicated child helper process (`skc computer __indicator`).
// Reads NDJSON frames from stdin:
//   {"seq":1,"items":[{"kind":"window"|"display","id":"...","x":0,"y":0,"width":100,"height":100,"style":"active"|"paused"|"scope_only","badge":null}]}
// Exits immediately on stdin EOF or when the parent process dies.
//
// Visual spec:
// - Window border: 3pt inset, 10pt corner radius, sonar cyan #38BDF8 (active)
//   or amber #F59E0B dashed (paused), outer obsidian #090D16 60% contrast ring.
// - Display border: 2pt inset + optional top-center badge.
// - Nonactivating, ignoresMouseEvents = YES, sharingType = NSWindowSharingNone,
//   no shadow, excluded from Expose/Mission Control and window cycling.

#import <AppKit/AppKit.h>
#import <CoreGraphics/CoreGraphics.h>
#import <Foundation/Foundation.h>
#include <stdio.h>
#include <unistd.h>

@interface SkcOverlayView : NSView
@property(nonatomic, copy) NSString *styleName;
@property(nonatomic, copy) NSString *kindName;
@property(nonatomic, copy) NSString *badgeText;
@end

@implementation SkcOverlayView
- (BOOL)isOpaque {
	return NO;
}
- (void)drawRect:(NSRect)dirtyRect {
	(void)dirtyRect;
	[[NSColor clearColor] setFill];
	NSRectFill(self.bounds);

	BOOL isPaused = [self.styleName isEqualToString:@"paused"];
	BOOL isDisplay = [self.kindName isEqualToString:@"display"];
	CGFloat inset = isDisplay ? 2.0 : 3.0;
	CGFloat radius = isDisplay ? 4.0 : 10.0;
	NSRect r = NSInsetRect(self.bounds, inset, inset);
	if (r.size.width <= 2.0 || r.size.height <= 2.0) {
		return;
	}

	NSColor *obsidian = [NSColor colorWithSRGBRed:9.0 / 255.0
	                                        green:13.0 / 255.0
	                                         blue:22.0 / 255.0
	                                        alpha:0.60];
	NSColor *accent = isPaused ? [NSColor colorWithSRGBRed:245.0 / 255.0
	                                                 green:158.0 / 255.0
	                                                  blue:11.0 / 255.0
	                                                 alpha:0.95]
	                           : [NSColor colorWithSRGBRed:56.0 / 255.0
	                                                 green:189.0 / 255.0
	                                                  blue:248.0 / 255.0
	                                                 alpha:0.95];

	NSBezierPath *outer = [NSBezierPath bezierPathWithRoundedRect:r xRadius:radius yRadius:radius];
	[obsidian setStroke];
	outer.lineWidth = 4.0;
	[outer stroke];

	NSBezierPath *inner = [NSBezierPath bezierPathWithRoundedRect:r xRadius:radius yRadius:radius];
	[accent setStroke];
	inner.lineWidth = 2.0;
	if (isPaused) {
		CGFloat dash[2] = {6.0, 4.0};
		[inner setLineDash:dash count:2 phase:0.0];
	}
	[inner stroke];

	if (self.badgeText.length > 0) {
		NSDictionary *attrs = @{
			NSFontAttributeName: [NSFont systemFontOfSize:11.0 weight:NSFontWeightMedium],
			NSForegroundColorAttributeName: [NSColor whiteColor],
		};
		NSSize textSize = [self.badgeText sizeWithAttributes:attrs];
		CGFloat bw = textSize.width + 18.0;
		CGFloat bh = 22.0;
		NSRect badgeRect =
			NSMakeRect((self.bounds.size.width - bw) / 2.0, self.bounds.size.height - bh - 8.0, bw, bh);
		NSBezierPath *bg = [NSBezierPath bezierPathWithRoundedRect:badgeRect xRadius:6.0 yRadius:6.0];
		[[NSColor colorWithSRGBRed:9.0 / 255.0 green:13.0 / 255.0 blue:22.0 / 255.0 alpha:0.88]
			setFill];
		[bg fill];
		[accent setStroke];
		bg.lineWidth = 1.0;
		[bg stroke];
		[self.badgeText drawAtPoint:NSMakePoint(badgeRect.origin.x + 9.0, badgeRect.origin.y + 4.0)
		             withAttributes:attrs];
	}
}
@end

static CGFloat skc_primary_display_height(void) {
	CGRect mainBounds = CGDisplayBounds(CGMainDisplayID());
	return mainBounds.size.height > 0 ? mainBounds.size.height : 900.0;
}

static NSRect skc_cg_to_cocoa(double x, double y, double w, double h) {
	CGFloat primaryH = skc_primary_display_height();
	return NSMakeRect(x, primaryH - (y + h), w, h);
}

static NSPanel *skc_make_panel(NSRect frame, BOOL isDisplay) {
	NSPanel *panel =
		[[NSPanel alloc] initWithContentRect:frame
		                           styleMask:NSWindowStyleMaskBorderless | NSWindowStyleMaskNonactivatingPanel
		                             backing:NSBackingStoreBuffered
		                               defer:NO];
	panel.opaque = NO;
	panel.backgroundColor = [NSColor clearColor];
	panel.hasShadow = NO;
	panel.ignoresMouseEvents = YES;
	panel.sharingType = NSWindowSharingNone;
	panel.level = isDisplay ? NSStatusWindowLevel : NSFloatingWindowLevel;
	panel.collectionBehavior = NSWindowCollectionBehaviorCanJoinAllSpaces |
	                           NSWindowCollectionBehaviorStationary |
	                           NSWindowCollectionBehaviorIgnoresCycle |
	                           NSWindowCollectionBehaviorTransient;
	panel.hidesOnDeactivate = NO;
	SkcOverlayView *view = [[SkcOverlayView alloc] initWithFrame:NSMakeRect(0, 0, frame.size.width, frame.size.height)];
	view.autoresizingMask = NSViewWidthSizable | NSViewHeightSizable;
	panel.contentView = view;
	return panel;
}

int32_t skc_run_indicator_helper(void) {
	@autoreleasepool {
		NSApplication *app = [NSApplication sharedApplication];
		[app setActivationPolicy:NSApplicationActivationPolicyAccessory];

		NSMutableDictionary<NSString *, NSPanel *> *panels = [NSMutableDictionary dictionary];
		pid_t parentPid = getppid();

		// Monitor stdin on a background queue; exit cleanly on EOF or parent death.
		dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
			char buf[65536];
			while (fgets(buf, sizeof(buf), stdin) != NULL) {
				if (getppid() != parentPid) {
					break;
				}
				NSData *data = [NSData dataWithBytes:buf length:strlen(buf)];
				NSDictionary *msg = [NSJSONSerialization JSONObjectWithData:data options:0 error:nil];
				if (![msg isKindOfClass:[NSDictionary class]]) {
					continue;
				}
				NSArray *items = msg[@"items"];
				dispatch_async(dispatch_get_main_queue(), ^{
					NSMutableSet<NSString *> *activeIds = [NSMutableSet set];
					if ([items isKindOfClass:[NSArray class]]) {
						for (NSDictionary *item in items) {
							if (![item isKindOfClass:[NSDictionary class]]) continue;
							NSString *itemId = item[@"id"];
							if (![itemId isKindOfClass:[NSString class]]) continue;
							[activeIds addObject:itemId];
							double x = [item[@"x"] doubleValue];
							double y = [item[@"y"] doubleValue];
							double w = [item[@"width"] doubleValue];
							double h = [item[@"height"] doubleValue];
							if (w <= 1.0 || h <= 1.0) continue;
							NSString *kind = [item[@"kind"] isKindOfClass:[NSString class]] ? item[@"kind"] : @"window";
							NSString *style = [item[@"style"] isKindOfClass:[NSString class]] ? item[@"style"] : @"active";
							NSString *badge = [item[@"badge"] isKindOfClass:[NSString class]] ? item[@"badge"] : nil;
							NSRect frame = skc_cg_to_cocoa(x, y, w, h);
							NSPanel *panel = panels[itemId];
							if (!panel) {
								panel = skc_make_panel(frame, [kind isEqualToString:@"display"]);
								panels[itemId] = panel;
							} else {
								[panel setFrame:frame display:NO];
							}
							SkcOverlayView *view = (SkcOverlayView *)panel.contentView;
							view.kindName = kind;
							view.styleName = style;
							view.badgeText = badge;
							[view setNeedsDisplay:YES];
							[panel orderFrontRegardless];
						}
					}
					for (NSString *existingId in [panels.allKeys copy]) {
						if (![activeIds containsObject:existingId]) {
							[panels[existingId] orderOut:nil];
							[panels removeObjectForKey:existingId];
						}
					}
				});
			}
			dispatch_async(dispatch_get_main_queue(), ^{
				for (NSPanel *p in panels.allValues) {
					[p orderOut:nil];
				}
				[app terminate:nil];
			});
		});

		[app run];
	}
	return 0;
}
