// Stage 0 (b) manual probe: can a private CGVirtualDisplay be created and destroyed
// without changing the main display epoch, and can our own fixture window be moved
// onto it and restored?
//
// Standalone and local only. Not part of the cargo build (cargo only auto-discovers
// .rs examples). Build and run by hand, with the user present:
//
//   xcrun clang -fobjc-arc -framework AppKit -framework CoreGraphics \
//     crates/skc-natives/examples/virtual_display_probe.m -o /tmp/skc-virtual-display-probe
//   /tmp/skc-virtual-display-probe
//
// Safety contract:
// - Every run requires a typed approval phrase on an interactive terminal; no flag,
//   env var, or piped stdin can bypass it.
// - Only this process's own borderless fixture window is moved; no other app or window
//   is touched, no input is synthesized, no screenshots are taken, nothing is written.
// - The fixture window is restored before the virtual display is destroyed, on success,
//   failure, Ctrl-C/SIGTERM/SIGHUP, and the 60 s watchdog. The OS also reclaims the
//   virtual display if the process dies.
// - Output is one line: PASS/FAIL/REFUSED plus a short reason. Exit 0/1/2.
// - Cursor, focus and clipboard are shared with the real desktop; this probe does not
//   isolate input.

#import <AppKit/AppKit.h>
#import <CoreGraphics/CoreGraphics.h>
#include <math.h>
#include <signal.h>
#include <stdio.h>
#include <string.h>
#include <unistd.h>

// Private CoreGraphics API, resolved at runtime via NSClassFromString. Declared on
// NSObject only so ARC applies correct init-family ownership (a leaked extra retain
// would keep the virtual display alive until process exit).
@interface NSObject (SKCVirtualDisplayPrivate)
- (instancetype)initWithDescriptor:(id)descriptor;
- (instancetype)initWithWidth:(unsigned int)width height:(unsigned int)height refreshRate:(double)refreshRate;
- (BOOL)applySettings:(id)settings;
- (CGDirectDisplayID)displayID;
@end

static const char *const kPhrase = "I AM PRESENT AND APPROVE THIS VIRTUAL DISPLAY TEST";
static const unsigned int kVW = 1280, kVH = 720;
static const CGFloat kFixtureW = 320, kFixtureH = 200;
enum { kMaxDisplays = 32 };

typedef struct {
	CGDirectDisplayID id;
	CGRect bounds;
} DisplayRect;

// Geometry "epoch": main display identity, bounds, mode, rotation, and every other
// online display's bounds (excluding the virtual one).
typedef struct {
	CGDirectDisplayID mainID;
	CGRect mainBounds;
	size_t pixelsWide, pixelsHigh, modeW, modeH;
	double refresh, rotation;
	uint32_t count;
	DisplayRect displays[kMaxDisplays];
} Epoch;

// 1 = signal, 2 = watchdog. Only written from main-queue dispatch sources.
static int gAbort = 0;
static BOOL gTerminated = NO;
static NSObject *gDisplay = nil;
static NSWindow *gWindow = nil;
static NSRect gOrigFrame;
static BOOL gMoved = NO;
static dispatch_source_t gSignals[3];

static NSString *abortReason(void) {
	return gAbort == 2 ? @"FAIL aborted: 60 s watchdog" : @"FAIL aborted: signal";
}

static BOOL snapshot(Epoch *e, CGDirectDisplayID exclude) {
	memset(e, 0, sizeof *e);
	e->mainID = CGMainDisplayID();
	e->mainBounds = CGDisplayBounds(e->mainID);
	e->pixelsWide = CGDisplayPixelsWide(e->mainID);
	e->pixelsHigh = CGDisplayPixelsHigh(e->mainID);
	e->rotation = CGDisplayRotation(e->mainID);
	CGDisplayModeRef mode = CGDisplayCopyDisplayMode(e->mainID);
	if (!mode) return NO;
	e->modeW = CGDisplayModeGetPixelWidth(mode);
	e->modeH = CGDisplayModeGetPixelHeight(mode);
	e->refresh = CGDisplayModeGetRefreshRate(mode);
	CGDisplayModeRelease(mode);
	CGDirectDisplayID ids[kMaxDisplays];
	uint32_t n = 0;
	if (CGGetOnlineDisplayList(kMaxDisplays, ids, &n) != kCGErrorSuccess) return NO;
	for (uint32_t i = 0; i < n; i++) {
		if (ids[i] == exclude) continue;
		e->displays[e->count++] = (DisplayRect){ids[i], CGDisplayBounds(ids[i])};
	}
	return YES;
}

static BOOL epochEqual(const Epoch *a, const Epoch *b) {
	if (a->mainID != b->mainID || !CGRectEqualToRect(a->mainBounds, b->mainBounds) ||
		a->pixelsWide != b->pixelsWide || a->pixelsHigh != b->pixelsHigh || a->modeW != b->modeW ||
		a->modeH != b->modeH || a->refresh != b->refresh || a->rotation != b->rotation || a->count != b->count)
		return NO;
	for (uint32_t i = 0; i < a->count; i++) {
		BOOL found = NO;
		for (uint32_t j = 0; j < b->count && !found; j++)
			found = a->displays[i].id == b->displays[j].id &&
					CGRectEqualToRect(a->displays[i].bounds, b->displays[j].bounds);
		if (!found) return NO;
	}
	return YES;
}

static BOOL isOnline(CGDirectDisplayID did) {
	CGDirectDisplayID ids[kMaxDisplays];
	uint32_t n = 0;
	if (CGGetOnlineDisplayList(kMaxDisplays, ids, &n) != kCGErrorSuccess) return NO;
	for (uint32_t i = 0; i < n; i++)
		if (ids[i] == did) return YES;
	return NO;
}

// Spin the AppKit event loop (also services the main dispatch queue: signal sources,
// watchdog, display callbacks). Cleanup pumps are not abortable.
static void pump(NSTimeInterval seconds, BOOL abortable) {
	NSDate *until = [NSDate dateWithTimeIntervalSinceNow:seconds];
	do {
		@autoreleasepool {
			NSEvent *ev = [NSApp nextEventMatchingMask:NSEventMaskAny
											 untilDate:[NSDate dateWithTimeIntervalSinceNow:0.02]
												inMode:NSDefaultRunLoopMode
											   dequeue:YES];
			if (ev) [NSApp sendEvent:ev];
		}
	} while (!(abortable && gAbort) && until.timeIntervalSinceNow > 0);
}

static BOOL waitFor(BOOL (^cond)(void), NSTimeInterval timeout, BOOL abortable) {
	NSDate *until = [NSDate dateWithTimeIntervalSinceNow:timeout];
	while (!cond()) {
		if ((abortable && gAbort) || until.timeIntervalSinceNow <= 0) return NO;
		pump(0.05, abortable);
	}
	return YES;
}

static NSScreen *screenFor(CGDirectDisplayID did) {
	for (NSScreen *s in NSScreen.screens) {
		NSNumber *n = s.deviceDescription[@"NSScreenNumber"];
		if (n.unsignedIntValue == did) return s;
	}
	return nil;
}

static BOOL framesClose(NSRect a, NSRect b) {
	return fabs(a.origin.x - b.origin.x) <= 2 && fabs(a.origin.y - b.origin.y) <= 2 &&
		   fabs(a.size.width - b.size.width) <= 2 && fabs(a.size.height - b.size.height) <= 2;
}

static NSString *createDisplay(CGDirectDisplayID *out) {
	Class D = NSClassFromString(@"CGVirtualDisplayDescriptor");
	Class V = NSClassFromString(@"CGVirtualDisplay");
	Class S = NSClassFromString(@"CGVirtualDisplaySettings");
	Class M = NSClassFromString(@"CGVirtualDisplayMode");
	if (!D || !V || !S || !M) return @"FAIL COMPUTER_VIRTUAL_DISPLAY_UNAVAILABLE: classes missing";
	if (![V instancesRespondToSelector:@selector(initWithDescriptor:)] ||
		![V instancesRespondToSelector:@selector(applySettings:)] ||
		![V instancesRespondToSelector:@selector(displayID)] ||
		![M instancesRespondToSelector:@selector(initWithWidth:height:refreshRate:)])
		return @"FAIL COMPUTER_VIRTUAL_DISPLAY_UNAVAILABLE: selectors missing";
	@try {
		@autoreleasepool {
			NSObject *desc = [D new];
			[desc setValue:dispatch_get_main_queue() forKey:@"queue"];
			[desc setValue:@"skc-vd-probe" forKey:@"name"];
			[desc setValue:@(kVW) forKey:@"maxPixelsWide"];
			[desc setValue:@(kVH) forKey:@"maxPixelsHigh"];
			[desc setValue:[NSValue valueWithSize:NSMakeSize(300, 170)] forKey:@"sizeInMillimeters"];
			[desc setValue:@(0x5343) forKey:@"vendorID"];
			[desc setValue:@(0x0B01) forKey:@"productID"];
			[desc setValue:@(1) forKey:@"serialNum"];
			void (^onTerminate)(id, id) = ^(id a, id b) {
				(void)a;
				(void)b;
				gTerminated = YES;
			};
			[desc setValue:onTerminate forKey:@"terminationHandler"];

			gDisplay = [[V alloc] initWithDescriptor:desc];
			if (!gDisplay) return @"FAIL COMPUTER_VIRTUAL_DISPLAY_FAILED: initWithDescriptor returned nil";

			NSObject *mode = [[M alloc] initWithWidth:kVW height:kVH refreshRate:60.0];
			NSObject *settings = [S new];
			[settings setValue:@0 forKey:@"hiDPI"];
			[settings setValue:(mode ? @[ mode ] : @[]) forKey:@"modes"];
			if (!mode || ![gDisplay applySettings:settings])
				return @"FAIL COMPUTER_VIRTUAL_DISPLAY_FAILED: applySettings rejected";
			*out = [gDisplay displayID];
			if (*out == kCGNullDirectDisplay) return @"FAIL COMPUTER_VIRTUAL_DISPLAY_FAILED: displayID is 0";
		}
	} @catch (NSException *ex) {
		return [NSString stringWithFormat:@"FAIL COMPUTER_VIRTUAL_DISPLAY_UNAVAILABLE: %@", ex.name];
	}
	return nil;
}

static NSString *run(const Epoch *before, CGDirectDisplayID *vid) {
	NSString *err = createDisplay(vid);
	if (err) return err;
	CGDirectDisplayID v = *vid;
	if (!waitFor(^{ return isOnline(v); }, 5, YES))
		return gAbort ? abortReason() : @"FAIL virtual display never came online";
	pump(0.5, YES); // let the display configuration settle before measuring
	if (gAbort) return abortReason();

	Epoch during;
	if (!snapshot(&during, v)) return @"FAIL could not read display geometry";
	if (!epochEqual(before, &during)) return @"FAIL COMPUTER_VIRTUAL_DISPLAY_FAILED: main display epoch changed on create";

	if (!waitFor(^{ return (BOOL)(screenFor(v) != nil); }, 5, YES))
		return gAbort ? abortReason() : @"FAIL no NSScreen for virtual display";
	NSRect vf = screenFor(v).frame;
	NSScreen *primary = NSScreen.screens.firstObject;
	if (!primary) return @"FAIL no primary NSScreen";
	NSRect pf = primary.visibleFrame;

	// Our own fixture window only. Borderless, so AppKit does not constrain its frame;
	// ordered front without activating the app, so focus stays where the user left it.
	gWindow = [[NSWindow alloc]
		initWithContentRect:NSMakeRect(NSMidX(pf) - kFixtureW / 2, NSMidY(pf) - kFixtureH / 2, kFixtureW, kFixtureH)
				  styleMask:NSWindowStyleMaskBorderless
					backing:NSBackingStoreBuffered
					  defer:NO];
	gWindow.releasedWhenClosed = NO;
	gWindow.title = @"skc-vd-probe-fixture";
	gWindow.backgroundColor = NSColor.systemGrayColor;
	[gWindow orderFrontRegardless];
	pump(0.2, YES);
	gOrigFrame = gWindow.frame;
	if (gAbort) return abortReason();

	gMoved = YES; // set before moving so cleanup restores even if setFrame half-applies
	[gWindow setFrame:NSMakeRect(NSMidX(vf) - kFixtureW / 2, NSMidY(vf) - kFixtureH / 2, kFixtureW, kFixtureH)
			  display:YES];
	pump(0.3, YES);
	if (gAbort) return abortReason();
	NSNumber *on = gWindow.screen.deviceDescription[@"NSScreenNumber"];
	if (on.unsignedIntValue != v) return @"FAIL fixture window did not land on virtual display";

	[gWindow setFrame:gOrigFrame display:YES];
	pump(0.3, NO);
	if (!framesClose(gWindow.frame, gOrigFrame)) return @"FAIL fixture window restore mismatch";
	gMoved = NO;

	if (!snapshot(&during, v) || !epochEqual(before, &during))
		return @"FAIL COMPUTER_VIRTUAL_DISPLAY_FAILED: main display epoch changed during test";
	if (gTerminated) return @"FAIL virtual display terminated early";
	return gAbort ? abortReason() : nil;
}

// Idempotent: restore the fixture window first, then destroy the display regardless
// of restore outcome (a held display would break the kill-switch promise).
static NSString *cleanup(void) {
	NSString *err = nil;
	if (gWindow) {
		if (gMoved) {
			[gWindow setFrame:gOrigFrame display:YES];
			pump(0.3, NO);
			if (framesClose(gWindow.frame, gOrigFrame))
				gMoved = NO;
			else
				err = @"FAIL cleanup: fixture window restore mismatch";
		}
		[gWindow orderOut:nil];
		gWindow = nil;
	}
	@autoreleasepool {
		gDisplay = nil;
	}
	return err;
}

static void installAbortSources(void) {
	const int sigs[3] = {SIGINT, SIGTERM, SIGHUP};
	for (int i = 0; i < 3; i++) {
		signal(sigs[i], SIG_IGN); // deliver via dispatch source instead of default termination
		gSignals[i] = dispatch_source_create(DISPATCH_SOURCE_TYPE_SIGNAL, (uintptr_t)sigs[i], 0, dispatch_get_main_queue());
		dispatch_source_set_event_handler(gSignals[i], ^{
			if (!gAbort) gAbort = 1;
		});
		dispatch_resume(gSignals[i]);
	}
	dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 60 * NSEC_PER_SEC), dispatch_get_main_queue(), ^{
		if (!gAbort) gAbort = 2;
	});
}

static int finish(int code, NSString *line) {
	printf("%s\n", line.UTF8String);
	fflush(stdout);
	return code;
}

static BOOL approved(void) {
	if (!isatty(STDIN_FILENO)) return NO;
	fprintf(stderr,
			"skc virtual display probe (Stage 0 b)\n"
			"Creates a temporary %ux%u virtual display, moves only this probe's own fixture window onto it,\n"
			"restores the window, destroys the display, and checks the main display geometry is unchanged.\n"
			"Your screen arrangement may flicker. Cursor, focus and clipboard are NOT isolated.\n"
			"Ctrl-C aborts and restores. Nothing is captured or saved.\n"
			"Type exactly: %s\n> ",
			kVW, kVH, kPhrase);
	char buf[256];
	if (!fgets(buf, sizeof buf, stdin)) return NO;
	buf[strcspn(buf, "\r\n")] = '\0';
	return strcmp(buf, kPhrase) == 0;
}

int main(void) {
	@autoreleasepool {
		// No side effects before approval.
		if (!isatty(STDIN_FILENO)) return finish(2, @"REFUSED interactive terminal required");
		if (!approved()) return finish(2, @"REFUSED approval phrase not entered");

		installAbortSources();
		[NSApplication sharedApplication];
		[NSApp setActivationPolicy:NSApplicationActivationPolicyAccessory];
		[NSApp finishLaunching];

		Epoch before;
		if (!snapshot(&before, kCGNullDirectDisplay)) return finish(1, @"FAIL could not read display geometry");

		CGDirectDisplayID vid = kCGNullDirectDisplay;
		NSString *result = run(&before, &vid);
		NSString *cleanupErr = cleanup();

		NSString *post = nil;
		if (vid != kCGNullDirectDisplay && !waitFor(^{ return (BOOL)!isOnline(vid); }, 5, NO))
			post = @"FAIL virtual display still online after destroy";
		Epoch after;
		if (!post && (!snapshot(&after, kCGNullDirectDisplay) || !epochEqual(&before, &after)))
			post = @"FAIL display epoch differs after destroy";

		if (result) return finish(1, result);
		if (cleanupErr) return finish(1, cleanupErr);
		if (post) return finish(1, post);
		return finish(0, @"PASS created, fixture moved and restored, destroyed; main display epoch unchanged");
	}
}
