// Runtime-only private CGVirtualDisplay bridge (macOS 14+, opt-in).
//
// Uses `NSClassFromString` exclusively; never links any private framework.
// Ownership of the created `CGVirtualDisplay` is held via a retained opaque
// `void *` handle released exactly once by `skc_vdisplay_destroy`.

#import <CoreGraphics/CoreGraphics.h>
#import <Foundation/Foundation.h>
#include <dispatch/dispatch.h>
#include <stdint.h>

@interface NSObject (SKCVirtualDisplayBridge)
- (instancetype)initWithDescriptor:(id)descriptor;
- (instancetype)initWithWidth:(unsigned int)width
                       height:(unsigned int)height
                  refreshRate:(double)refreshRate;
- (BOOL)applySettings:(id)settings;
- (CGDirectDisplayID)displayID;
@end

int32_t skc_vdisplay_available(void) {
	@autoreleasepool {
		return (NSClassFromString(@"CGVirtualDisplay") != nil &&
		        NSClassFromString(@"CGVirtualDisplayDescriptor") != nil &&
		        NSClassFromString(@"CGVirtualDisplaySettings") != nil &&
		        NSClassFromString(@"CGVirtualDisplayMode") != nil)
		           ? 1
		           : 0;
	}
}

void *skc_vdisplay_create(uint32_t width, uint32_t height, uint32_t *out_display_id) {
	if (out_display_id == NULL || width == 0 || height == 0) {
		return NULL;
	}
	*out_display_id = 0;
	@autoreleasepool {
		Class descCls = NSClassFromString(@"CGVirtualDisplayDescriptor");
		Class dispCls = NSClassFromString(@"CGVirtualDisplay");
		Class settingsCls = NSClassFromString(@"CGVirtualDisplaySettings");
		Class modeCls = NSClassFromString(@"CGVirtualDisplayMode");
		if (!descCls || !dispCls || !settingsCls || !modeCls) {
			return NULL;
		}
		id desc = [descCls new];
		[desc setValue:@"SKC Isolated Display" forKey:@"name"];
		[desc setValue:@(width) forKey:@"maxPixelsWide"];
		[desc setValue:@(height) forKey:@"maxPixelsHigh"];
		[desc setValue:[NSValue valueWithSize:NSMakeSize(width, height)] forKey:@"sizeInMillimeters"];
		[desc setValue:@(0x1234u) forKey:@"productID"];
		[desc setValue:@(0x5678u) forKey:@"vendorID"];
		[desc setValue:@(0x0001u) forKey:@"serialNum"];
		[desc setValue:dispatch_get_global_queue(QOS_CLASS_DEFAULT, 0) forKey:@"queue"];

		id display = [[dispCls alloc] initWithDescriptor:desc];
		if (!display) {
			return NULL;
		}
		id mode = [[modeCls alloc] initWithWidth:width height:height refreshRate:60.0];
		id settings = [settingsCls new];
		[settings setValue:@(0u) forKey:@"hiDPI"];
		[settings setValue:@[mode] forKey:@"modes"];
		if (![display applySettings:settings]) {
			return NULL;
		}
		CGDirectDisplayID did = [display displayID];
		if (did == 0) {
			return NULL;
		}
		*out_display_id = (uint32_t)did;
		return (__bridge_retained void *)display;
	}
}

void skc_vdisplay_destroy(void *handle) {
	if (handle == NULL) {
		return;
	}
	@autoreleasepool {
		id display = (__bridge_transfer id)handle;
		(void)display;
	}
}
