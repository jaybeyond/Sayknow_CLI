// ScreenCaptureKit single-frame capture for the computer-use tool (macOS 14+).
//
// Compiled by `crates/skc-natives/build.rs` with `-fobjc-arc`. ScreenCaptureKit
// is weak-linked so the `.node` still loads where the framework or its classes
// are missing; every entry point checks the OS version and class presence at
// runtime before touching an SCK symbol. `@available` is intentionally not used:
// it needs `__isPlatformVersionAtLeast` from compiler-rt, which rustc's
// `-nodefaultlibs` link line does not provide.
//
// Callbacks arrive on SCK's private queues. The calling (non-main) thread waits
// on a semaphore until one shared deadline; on timeout the call returns and the
// late callback writes only into its own retained box, which is then released.
// No pixels or error text leave this file except the RGBA buffer of a frame the
// caller's app filter allowed.

#import <CoreGraphics/CoreGraphics.h>
#import <Foundation/Foundation.h>
#import <ScreenCaptureKit/ScreenCaptureKit.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Wunguarded-availability"
#pragma clang diagnostic ignored "-Wunguarded-availability-new"

// Keep in sync with `screen.rs`.
enum {
	SKC_SCK_OK = 0,
	SKC_SCK_UNAVAILABLE = 1,
	SKC_SCK_CONTENT_FAILED = 2,
	SKC_SCK_DISPLAY_NOT_FOUND = 3,
	SKC_SCK_CAPTURE_FAILED = 4,
	SKC_SCK_TIMEOUT = 5,
	SKC_SCK_CONTEXT_FAILED = 6,
	SKC_SCK_INVALID_ARGUMENT = 7,
};

enum {
	SKC_SCK_FILTER_ONLY_APPS = 0,
	SKC_SCK_FILTER_EXCEPT_APPS = 1,
};

typedef struct {
	uint8_t *rgba;
	size_t rgba_len;
	uint32_t width_px;
	uint32_t height_px;
	double frame_x;
	double frame_y;
	double frame_width;
	double frame_height;
	double point_pixel_scale;
	uint32_t display_id;
	uint32_t matched_app_count;
	int64_t os_error_code;
} SkcSckFrame;

@interface SkcSckBox : NSObject {
  @public
	dispatch_semaphore_t done;
	id content;
	CGImageRef image;
	NSError *error;
}
@end

@implementation SkcSckBox
- (instancetype)init {
	if ((self = [super init])) {
		done = dispatch_semaphore_create(0);
	}
	return self;
}

- (void)dealloc {
	if (image != NULL) {
		CGImageRelease(image);
	}
}
@end

static BOOL skc_sck_runtime_supported(void) {
	NSOperatingSystemVersion v14 = {14, 0, 0};
	return [[NSProcessInfo processInfo] isOperatingSystemAtLeastVersion:v14] &&
	       NSClassFromString(@"SCShareableContent") != nil &&
	       NSClassFromString(@"SCScreenshotManager") != nil;
}

static BOOL skc_sck_pid_listed(pid_t pid, const int32_t *pids, size_t count) {
	for (size_t i = 0; i < count; i++) {
		if (pids[i] == pid) {
			return YES;
		}
	}
	return NO;
}

static int32_t skc_sck_rasterize(CGImageRef image, SkcSckFrame *out) {
	size_t width = CGImageGetWidth(image);
	size_t height = CGImageGetHeight(image);
	if (width == 0 || height == 0 || width > UINT32_MAX || height > UINT32_MAX ||
	    width > SIZE_MAX / 4 / height) {
		return SKC_SCK_CAPTURE_FAILED;
	}
	size_t stride = width * 4;
	size_t len = stride * height;
	uint8_t *buffer = calloc(len, 1);
	if (buffer == NULL) {
		return SKC_SCK_CONTEXT_FAILED;
	}
	CGColorSpaceRef space = CGColorSpaceCreateWithName(kCGColorSpaceSRGB);
	if (space == NULL) {
		free(buffer);
		return SKC_SCK_CONTEXT_FAILED;
	}
	// RGBA8888, same layout as the legacy CoreGraphics capture path.
	CGContextRef context =
		CGBitmapContextCreate(buffer, width, height, 8, stride, space,
		                      kCGImageAlphaPremultipliedLast | kCGBitmapByteOrder32Big);
	CGColorSpaceRelease(space);
	if (context == NULL) {
		free(buffer);
		return SKC_SCK_CONTEXT_FAILED;
	}
	CGContextDrawImage(context, CGRectMake(0, 0, (CGFloat)width, (CGFloat)height), image);
	CGContextRelease(context);

	out->rgba = buffer;
	out->rgba_len = len;
	out->width_px = (uint32_t)width;
	out->height_px = (uint32_t)height;
	return SKC_SCK_OK;
}

static int32_t skc_sck_capture_impl(uint32_t display_id, int32_t mode, const int32_t *pids,
                                    size_t pid_count, uint64_t timeout_ms, SkcSckFrame *out) {
	uint64_t max_ms = (uint64_t)INT64_MAX / NSEC_PER_MSEC;
	int64_t timeout_ns = (int64_t)((timeout_ms < max_ms ? timeout_ms : max_ms) * NSEC_PER_MSEC);
	dispatch_time_t deadline = dispatch_time(DISPATCH_TIME_NOW, timeout_ns);

	SkcSckBox *content_box = [SkcSckBox new];
	[SCShareableContent
		getShareableContentExcludingDesktopWindows:NO
		                       onScreenWindowsOnly:YES
		                         completionHandler:^(SCShareableContent *content, NSError *error) {
			                         content_box->content = content;
			                         content_box->error = error;
			                         dispatch_semaphore_signal(content_box->done);
		                         }];
	if (dispatch_semaphore_wait(content_box->done, deadline) != 0) {
		return SKC_SCK_TIMEOUT;
	}
	SCShareableContent *content = content_box->content;
	if (content == nil) {
		out->os_error_code = content_box->error != nil ? (int64_t)content_box->error.code : 0;
		return SKC_SCK_CONTENT_FAILED;
	}

	SCDisplay *display = nil;
	for (SCDisplay *candidate in content.displays) {
		if (candidate.displayID == display_id) {
			display = candidate;
			break;
		}
	}
	if (display == nil) {
		return SKC_SCK_DISPLAY_NOT_FOUND;
	}

	NSMutableArray<SCRunningApplication *> *apps = [NSMutableArray array];
	for (SCRunningApplication *app in content.applications) {
		if (skc_sck_pid_listed(app.processID, pids, pid_count)) {
			[apps addObject:app];
		}
	}
	out->matched_app_count = (uint32_t)apps.count;

	SCContentFilter *filter =
		(mode == SKC_SCK_FILTER_ONLY_APPS && apps.count > 0)
			? [[SCContentFilter alloc] initWithDisplay:display
			                     includingApplications:apps
			                          exceptingWindows:@[]]
			: [[SCContentFilter alloc]
				  initWithDisplay:display
				  excludingApplications:(mode == SKC_SCK_FILTER_ONLY_APPS ? content.applications : apps)
				       exceptingWindows:@[]];
	CGRect frame = display.frame;
	double scale = (double)filter.pointPixelScale;
	size_t width = (size_t)llround(frame.size.width * scale);
	size_t height = (size_t)llround(frame.size.height * scale);
	if (width == 0 || height == 0) {
		return SKC_SCK_CAPTURE_FAILED;
	}

	SCStreamConfiguration *config = [SCStreamConfiguration new];
	config.sourceRect = CGRectMake(0, 0, frame.size.width, frame.size.height);
	config.width = width;
	config.height = height;
	config.showsCursor = NO;
	config.colorSpaceName = kCGColorSpaceSRGB;

	SkcSckBox *image_box = [SkcSckBox new];
	[SCScreenshotManager captureImageWithFilter:filter
	                              configuration:config
	                          completionHandler:^(CGImageRef image, NSError *error) {
		                          if (image != NULL) {
			                          image_box->image = CGImageRetain(image);
		                          }
		                          image_box->error = error;
		                          dispatch_semaphore_signal(image_box->done);
	                          }];
	if (dispatch_semaphore_wait(image_box->done, deadline) != 0) {
		return SKC_SCK_TIMEOUT;
	}
	if (image_box->image == NULL) {
		out->os_error_code = image_box->error != nil ? (int64_t)image_box->error.code : 0;
		return SKC_SCK_CAPTURE_FAILED;
	}

	out->frame_x = frame.origin.x;
	out->frame_y = frame.origin.y;
	out->frame_width = frame.size.width;
	out->frame_height = frame.size.height;
	out->point_pixel_scale = scale;
	out->display_id = display_id;
	return skc_sck_rasterize(image_box->image, out);
}

int32_t skc_sck_available(void) { return skc_sck_runtime_supported() ? 1 : 0; }

int32_t skc_sck_capture_display(uint32_t display_id, int32_t mode, const int32_t *pids,
                                size_t pid_count, uint64_t timeout_ms, SkcSckFrame *out) {
	if (out == NULL) {
		return SKC_SCK_INVALID_ARGUMENT;
	}
	memset(out, 0, sizeof(*out));
	if ((pids == NULL && pid_count != 0) ||
	    (mode != SKC_SCK_FILTER_ONLY_APPS && mode != SKC_SCK_FILTER_EXCEPT_APPS)) {
		return SKC_SCK_INVALID_ARGUMENT;
	}
	if (!skc_sck_runtime_supported()) {
		return SKC_SCK_UNAVAILABLE;
	}
	@autoreleasepool {
		int32_t status = skc_sck_capture_impl(display_id, mode, pids, pid_count, timeout_ms, out);
		if (status != SKC_SCK_OK) {
			free(out->rgba);
			out->rgba = NULL;
			out->rgba_len = 0;
		}
		return status;
	}
}

void skc_sck_free_frame(SkcSckFrame *frame) {
	if (frame == NULL) {
		return;
	}
	free(frame->rgba);
	frame->rgba = NULL;
	frame->rgba_len = 0;
}

#pragma clang diagnostic pop
