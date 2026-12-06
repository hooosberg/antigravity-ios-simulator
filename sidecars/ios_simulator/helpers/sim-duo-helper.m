// sim-duo-helper.m
//
// Persistent in-simulator helper for controlling Apple iPhone Duo foldable simulators
// via CoreSimulator / HID private APIs when executed with `xcrun simctl spawn`.
//
// Design and HID protocol credits (MIT):
// - Hinge slider & CoreMotion angle mechanism: https://github.com/artemnovichkov/hinge
// - Multi-display orientation & virtual HID touchscreen cloning: https://github.com/skarol/duoctl
//
// Compile (host automatically caches per Xcode developer dir):
//   xcrun -sdk iphonesimulator clang -fobjc-arc -O2 -arch arm64 \
//     -mios-simulator-version-min=17.0 -framework Foundation -framework IOKit -framework CoreMotion \
//     sim-duo-helper.m -o sim-duo-helper && codesign -f -s - sim-duo-helper
//
// Modes:
//   sim-duo-helper hinge <degrees>
//   sim-duo-helper hinge-sweep <from> <to> <seconds>
//   sim-duo-helper hinge-angle
//   sim-duo-helper orientation <portrait|pud|landscape-left|landscape-right|faceup|facedown>
//   sim-duo-helper touchscreens
//   sim-duo-helper tap <displayUUID> <nx> <ny> [hold-seconds]
//   sim-duo-helper swipe <displayUUID> <nx1> <ny1> <nx2> <ny2> [seconds]
//   sim-duo-helper daemon   (NDJSON on stdin -> JSON responses with reqId on stdout)

#import <Foundation/Foundation.h>
#import <dlfcn.h>
#import <mach/mach_time.h>
#import <objc/message.h>
#import <signal.h>

typedef struct __IOHIDEvent *IOHIDEventRef;
typedef struct __IOHIDEventSystemClient *IOHIDEventSystemClientRef;
typedef struct __IOHIDServiceClient *IOHIDServiceClientRef;

extern IOHIDEventSystemClientRef IOHIDEventSystemClientCreateWithType(CFAllocatorRef, int, CFDictionaryRef);
extern void IOHIDEventSystemClientDispatchEvent(IOHIDEventSystemClientRef, IOHIDEventRef);
extern CFArrayRef IOHIDEventSystemClientCopyServices(IOHIDEventSystemClientRef);
extern CFTypeRef IOHIDServiceClientCopyProperty(IOHIDServiceClientRef, CFStringRef);
extern CFDataRef IOCFSerialize(CFTypeRef, CFOptionFlags);
extern IOHIDEventRef IOHIDEventCreateVendorDefinedEvent(
    CFAllocatorRef, uint64_t, uint32_t usagePage, uint32_t usage,
    uint32_t version, const uint8_t *data, CFIndex length, uint32_t options);
extern IOHIDEventRef IOHIDEventCreateDigitizerEvent(
    CFAllocatorRef, uint64_t, uint32_t transducerType, uint32_t index,
    uint32_t identity, uint32_t eventMask, uint32_t buttonMask,
    double x, double y, double z, double tipPressure,
    double barrelPressure, Boolean range, Boolean touch, uint32_t options);
extern IOHIDEventRef IOHIDEventCreateDigitizerFingerEvent(
    CFAllocatorRef, uint64_t, uint32_t index, uint32_t identity,
    uint32_t eventMask, double x, double y, double z, double tipPressure,
    double twist, Boolean range, Boolean touch, uint32_t options);
extern void IOHIDEventAppendEvent(IOHIDEventRef parent, IOHIDEventRef child, uint32_t options);
extern void IOHIDEventSetIntegerValue(IOHIDEventRef, uint32_t field, CFIndex value);

enum {
    kClientTypeMonitor = 1,
    kClientTypeSimple = 4,
    kSerializeBinary = 1,
    kVendorUsagePage = 0xFF61,
    kVendorUsage = 0x5B,
    kDigitizerUsagePage = 0x0D,
    kTransducerHand = 3,
    kMaskRange = 1 << 0,
    kMaskTouch = 1 << 1,
    kMaskPosition = 1 << 2,
    kMaskIdentity = 1 << 5,
    kFieldDigitizerIsDisplayIntegrated = (11 << 16) | 25,
    kVirtualServiceEnumerated = 10,
};

static const double kMoveRate = 60.0;
static volatile sig_atomic_t gRunning = 1;

static void handleSignal(int sig) {
    (void)sig;
    gRunning = 0;
}

static double clamp01(double value) {
    if (!isfinite(value)) return 0.5;
    return fmin(fmax(value, 0.0), 1.0);
}

#pragma mark - Device state (hinge & orientation)

static NSArray<NSString *> *deviceStateProviders(void) {
    return @[ @"com.apple.Virtualization.VirtualMachines", @"com.apple.Virtualization" ];
}

static void dispatchDeviceState(IOHIDEventSystemClientRef client, NSString *source, NSString *type, id value) {
    for (NSString *provider in deviceStateProviders()) {
        NSDictionary *payload = @{
            @"provider": provider,
            @"source": source,
            @"type": type,
            @"value": value,
        };
        NSData *data = CFBridgingRelease(IOCFSerialize((__bridge CFTypeRef)payload, kSerializeBinary));
        if (!data) continue;
        IOHIDEventRef event = IOHIDEventCreateVendorDefinedEvent(
            NULL, mach_absolute_time(), kVendorUsagePage, kVendorUsage, 0,
            data.bytes, (CFIndex)data.length, 0);
        if (event) {
            IOHIDEventSystemClientDispatchEvent(client, event);
            CFRelease(event);
        }
    }
}

static IOHIDEventSystemClientRef createDeviceStateClient(void) {
    IOHIDEventSystemClientRef client = IOHIDEventSystemClientCreateWithType(NULL, kClientTypeSimple, NULL);
    if (!client) {
        fprintf(stderr, "sim-duo-helper: could not create HID event system client\n");
    }
    return client;
}

static void finishDeviceState(IOHIDEventSystemClientRef client) {
    usleep(90000);
    CFRelease(client);
}

static int postDeviceState(NSString *source, NSString *type, id value) {
    IOHIDEventSystemClientRef client = createDeviceStateClient();
    if (!client) return 1;
    dispatchDeviceState(client, source, type, value);
    finishDeviceState(client);
    return 0;
}

static int sweepHinge(double from, double to, double seconds) {
    IOHIDEventSystemClientRef client = createDeviceStateClient();
    if (!client) return 1;
    int steps = MAX(1, (int)(seconds * kMoveRate));
    for (int step = 1; step <= steps; step++) {
        double t = (double)step / steps;
        double eased = t * t * (3.0 - 2.0 * t);
        dispatchDeviceState(client, @"hinge-slider-control", @"range", @(from + (to - from) * eased));
        if (step < steps) usleep((useconds_t)(1e6 / kMoveRate));
    }
    finishDeviceState(client);
    return 0;
}

#pragma mark - Touchscreens

static NSArray<NSDictionary *> *enumerateTouchscreens(void) {
    IOHIDEventSystemClientRef client = IOHIDEventSystemClientCreateWithType(NULL, kClientTypeMonitor, NULL);
    if (!client) return @[];
    NSArray *services = CFBridgingRelease(IOHIDEventSystemClientCopyServices(client));
    NSArray *keys = @[
        @"PrimaryUsagePage", @"PrimaryUsage", @"DeviceUsagePairs",
        @"Product", @"Transport", @"Built-In", @"DeviceTypeHint",
        @"displayUUID", @"_ServiceID"
    ];
    NSMutableArray *result = [NSMutableArray array];
    for (id service in services) {
        NSMutableDictionary *props = [NSMutableDictionary dictionary];
        for (NSString *key in keys) {
            id value = CFBridgingRelease(IOHIDServiceClientCopyProperty(
                (__bridge IOHIDServiceClientRef)service,
                (__bridge CFStringRef)key));
            if (value) props[key] = value;
        }
        if ([props[@"PrimaryUsagePage"] intValue] == kDigitizerUsagePage && props[@"displayUUID"]) {
            [result addObject:props];
        }
    }
    CFRelease(client);
    return result;
}

@interface DuoTouchscreenClone : NSObject
@property (copy) NSDictionary *properties;
@property (strong) dispatch_semaphore_t enumerated;
@property (strong) id service;
@property (assign) BOOL active;
@end

@implementation DuoTouchscreenClone

- (BOOL)setProperty:(id)value forKey:(NSString *)key forService:(id)service {
    (void)value; (void)key; (void)service;
    return YES;
}

- (id)propertyForKey:(NSString *)key forService:(id)service {
    (void)service;
    return self.properties[key];
}

- (id)copyEventMatching:(NSDictionary *)matching forService:(id)service {
    (void)matching; (void)service;
    return nil;
}

- (BOOL)setOutputEvent:(id)event forService:(id)service {
    (void)event; (void)service;
    return YES;
}

- (void)notification:(NSInteger)type withProperty:(NSDictionary *)property forService:(id)service {
    (void)property; (void)service;
    if (type == kVirtualServiceEnumerated && self.enumerated) {
        dispatch_semaphore_signal(self.enumerated);
    }
}

- (BOOL)activate {
    if (!dlopen("/System/Library/PrivateFrameworks/HID.framework/HID", RTLD_NOW)) {
        fprintf(stderr, "sim-duo-helper: HID.framework dlopen failed: %s\n", dlerror());
        return NO;
    }
    Class serviceClass = NSClassFromString(@"HIDVirtualEventService");
    if (!serviceClass) {
        fprintf(stderr, "sim-duo-helper: HIDVirtualEventService missing\n");
        return NO;
    }
    self.enumerated = dispatch_semaphore_create(0);
    self.service = [serviceClass new];
    ((void (*)(id, SEL, id))objc_msgSend)(self.service, @selector(setDelegate:), self);
    ((void (*)(id, SEL, id))objc_msgSend)(
        self.service, @selector(setDispatchQueue:),
        dispatch_queue_create("com.ios-sim-pane.duo.touchscreen", DISPATCH_QUEUE_SERIAL));
    ((void (*)(id, SEL))objc_msgSend)(self.service, @selector(activate));
    if (dispatch_semaphore_wait(self.enumerated, dispatch_time(DISPATCH_TIME_NOW, 3 * NSEC_PER_SEC)) != 0) {
        fprintf(stderr, "sim-duo-helper: virtual touchscreen enumeration timeout\n");
        return NO;
    }
    self.active = YES;
    return YES;
}

- (BOOL)dispatchX:(double)x y:(double)y touching:(BOOL)touching moving:(BOOL)moving {
    if (!self.active || !self.service) return NO;
    uint64_t now = mach_absolute_time();
    uint32_t mask = moving ? kMaskPosition : (kMaskRange | kMaskTouch | kMaskIdentity);
    IOHIDEventRef hand = IOHIDEventCreateDigitizerEvent(
        NULL, now, kTransducerHand, 0, 0, mask, 0, x, y, 0, 0, 0,
        touching, touching, 0);
    IOHIDEventRef finger = IOHIDEventCreateDigitizerFingerEvent(
        NULL, now, 1, 2, mask, x, y, 0, touching ? 1.0 : 0.0,
        0, touching, touching, 0);
    IOHIDEventSetIntegerValue(hand, kFieldDigitizerIsDisplayIntegrated, 1);
    IOHIDEventSetIntegerValue(finger, kFieldDigitizerIsDisplayIntegrated, 1);
    IOHIDEventAppendEvent(hand, finger, 0);
    BOOL dispatched = ((BOOL (*)(id, SEL, id))objc_msgSend)(
        self.service, @selector(dispatchEvent:), (__bridge id)hand);
    CFRelease(finger);
    CFRelease(hand);
    return dispatched;
}

- (void)cancelWithDrain:(BOOL)drain {
    if (!self.active || !self.service) return;
    self.active = NO;
    if (drain) usleep(250000);
    ((void (*)(id, SEL))objc_msgSend)(self.service, @selector(cancel));
    self.service = nil;
}

@end

static DuoTouchscreenClone *cloneTouchscreenForUUID(NSString *displayUUID) {
    NSString *target = displayUUID.uppercaseString;
    if (!target.length) return nil;
    for (NSDictionary *props in enumerateTouchscreens()) {
        if ([[props[@"displayUUID"] uppercaseString] isEqualToString:target]) {
            NSMutableDictionary *cloned = [props mutableCopy];
            [cloned removeObjectForKey:@"_ServiceID"];
            cloned[@"Product"] = @"ios-sim-pane duo touchscreen";
            DuoTouchscreenClone *clone = [DuoTouchscreenClone new];
            clone.properties = cloned;
            return [clone activate] ? clone : nil;
        }
    }
    fprintf(stderr, "sim-duo-helper: no touchscreen for display %s\n", displayUUID.UTF8String);
    return nil;
}

#pragma mark - Hinge angle (CoreMotion)

@interface CMAngle : NSObject
- (float)angleDegrees;
@end

@interface CMAngleManager : NSObject
+ (BOOL)isAvailable;
- (void)startAngleUpdatesToQueue:(NSOperationQueue *)queue handler:(void (^)(CMAngle *angle))handler;
- (void)stopAngleUpdates;
@end

static BOOL readHingeAngle(double *outDegrees) {
    Class managerClass = NSClassFromString(@"CMAngleManager");
    if (!managerClass || ![managerClass isAvailable]) {
        return NO;
    }
    CMAngleManager *manager = [[managerClass alloc] init];
    dispatch_semaphore_t sem = dispatch_semaphore_create(0);
    __block BOOL got = NO;
    __block double deg = 0;
    NSOperationQueue *queue = [NSOperationQueue new];
    [manager startAngleUpdatesToQueue:queue handler:^(CMAngle *angle) {
        if (got) return;
        got = YES;
        deg = (double)[angle angleDegrees];
        dispatch_semaphore_signal(sem);
    }];
    dispatch_semaphore_wait(sem, dispatch_time(DISPATCH_TIME_NOW, (int64_t)(1.5 * NSEC_PER_SEC)));
    [manager stopAngleUpdates];
    if (got && outDegrees) *outDegrees = deg;
    return got;
}

#pragma mark - Single-shot helpers

static int cmdTap(NSString *displayUUID, double x, double y, double holdSeconds) {
    DuoTouchscreenClone *clone = cloneTouchscreenForUUID(displayUUID);
    if (!clone) return 1;
    BOOL ok = [clone dispatchX:x y:y touching:YES moving:NO];
    usleep((useconds_t)(holdSeconds * 1e6));
    ok = [clone dispatchX:x y:y touching:NO moving:NO] && ok;
    [clone cancelWithDrain:YES];
    return ok ? 0 : 1;
}

static int cmdSwipe(NSString *displayUUID, double x1, double y1, double x2, double y2, double seconds) {
    DuoTouchscreenClone *clone = cloneTouchscreenForUUID(displayUUID);
    if (!clone) return 1;
    int steps = MAX(2, (int)(seconds * kMoveRate));
    BOOL ok = [clone dispatchX:x1 y:y1 touching:YES moving:NO];
    for (int step = 1; step <= steps; step++) {
        double t = (double)step / steps;
        usleep((useconds_t)(1e6 / kMoveRate));
        ok = [clone dispatchX:x1 + (x2 - x1) * t y:y1 + (y2 - y1) * t touching:YES moving:YES] && ok;
    }
    ok = [clone dispatchX:x2 y:y2 touching:NO moving:NO] && ok;
    [clone cancelWithDrain:YES];
    return ok ? 0 : 1;
}

#pragma mark - Persistent Daemon Mode

static void emitJson(NSDictionary *dict) {
    NSError *err = nil;
    NSData *data = [NSJSONSerialization dataWithJSONObject:dict options:0 error:&err];
    if (!data) return;
    fwrite(data.bytes, 1, data.length, stdout);
    fputc('\n', stdout);
    fflush(stdout);
}

static NSSet<NSString *> *validOrientations(void) {
    static NSSet<NSString *> *s = nil;
    static dispatch_once_t onceToken;
    dispatch_once(&onceToken, ^{
        s = [NSSet setWithArray:@[ @"portrait", @"pud", @"landscape-left", @"landscape-right", @"faceup", @"facedown" ]];
    });
    return s;
}

static int runDaemon(void) {
    signal(SIGTERM, handleSignal);
    signal(SIGINT, handleSignal);
    setlinebuf(stdout);

    NSMutableDictionary<NSString *, DuoTouchscreenClone *> *clones = [NSMutableDictionary dictionary];
    emitJson(@{ @"event": @"ready" });

    NSFileHandle *in = [NSFileHandle fileHandleWithStandardInput];
    NSMutableData *buf = [NSMutableData new];

    while (gRunning) {
        NSData *chunk = nil;
        @try { chunk = [in availableData]; } @catch (id e) { break; }
        if (chunk.length == 0) break;
        [buf appendData:chunk];

        while (true) {
            const char *bytes = (const char *)buf.bytes;
            NSUInteger len = buf.length;
            NSUInteger nl = NSNotFound;
            for (NSUInteger i = 0; i < len; i++) {
                if (bytes[i] == '\n') { nl = i; break; }
            }
            if (nl == NSNotFound) break;
            NSData *line = [buf subdataWithRange:NSMakeRange(0, nl)];
            [buf replaceBytesInRange:NSMakeRange(0, nl + 1) withBytes:NULL length:0];
            if (line.length == 0) continue;

            NSError *err = nil;
            id obj = [NSJSONSerialization JSONObjectWithData:line options:0 error:&err];
            if (![obj isKindOfClass:NSDictionary.class]) continue;
            NSDictionary *cmd = (NSDictionary *)obj;
            NSString *type = cmd[@"type"];
            id reqId = cmd[@"reqId"];

            DuoTouchscreenClone *(^getClone)(NSString *) = ^DuoTouchscreenClone *(NSString *uuid) {
                NSString *key = uuid.uppercaseString;
                if (!key.length) return nil;
                DuoTouchscreenClone *existing = clones[key];
                if (existing && existing.active) return existing;
                DuoTouchscreenClone *created = cloneTouchscreenForUUID(key);
                if (created) clones[key] = created;
                return created;
            };

            if ([type isEqualToString:@"touch"]) {
                NSString *uuid = [cmd[@"displayUUID"] description] ?: @"";
                NSString *phase = [cmd[@"phase"] description] ?: @"down";
                double x = clamp01([cmd[@"x"] doubleValue]);
                double y = clamp01([cmd[@"y"] doubleValue]);
                BOOL touching = ![phase isEqualToString:@"up"];
                BOOL moving = [phase isEqualToString:@"move"];
                DuoTouchscreenClone *clone = getClone(uuid);
                BOOL ok = clone ? [clone dispatchX:x y:y touching:touching moving:moving] : NO;
                if (!ok && uuid.length) {
                    [clones[uuid.uppercaseString] cancelWithDrain:NO];
                    [clones removeObjectForKey:uuid.uppercaseString];
                    clone = getClone(uuid);
                    ok = clone ? [clone dispatchX:x y:y touching:touching moving:moving] : NO;
                }
                if (reqId) emitJson(@{ @"reqId": reqId, @"ok": @(ok) });
            } else if ([type isEqualToString:@"tap"]) {
                NSString *uuid = [cmd[@"displayUUID"] description] ?: @"";
                double x = clamp01([cmd[@"x"] doubleValue]);
                double y = clamp01([cmd[@"y"] doubleValue]);
                double holdSec = fmax(0.02, fmin(2.0, ([cmd[@"hold"] doubleValue] ?: 80.0) / 1000.0));
                DuoTouchscreenClone *clone = getClone(uuid);
                BOOL ok = clone ? [clone dispatchX:x y:y touching:YES moving:NO] : NO;
                usleep((useconds_t)(holdSec * 1e6));
                if (clone) ok = [clone dispatchX:x y:y touching:NO moving:NO] && ok;
                if (reqId) emitJson(@{ @"reqId": reqId, @"ok": @(ok) });
            } else if ([type isEqualToString:@"hinge"]) {
                double deg = fmin(fmax([cmd[@"degrees"] doubleValue], 0.0), 180.0);
                int rc = postDeviceState(@"hinge-slider-control", @"range", @(deg));
                if (reqId) emitJson(@{ @"reqId": reqId, @"ok": @(rc == 0) });
            } else if ([type isEqualToString:@"hinge-sweep"]) {
                double from = fmin(fmax([cmd[@"from"] doubleValue], 0.0), 180.0);
                double to = fmin(fmax([cmd[@"to"] doubleValue], 0.0), 180.0);
                double secs = fmax(0.05, [cmd[@"seconds"] doubleValue] ?: 0.45);
                int rc = sweepHinge(from, to, secs);
                if (reqId) emitJson(@{ @"reqId": reqId, @"ok": @(rc == 0) });
            } else if ([type isEqualToString:@"orientation"]) {
                NSString *value = [cmd[@"value"] description] ?: @"";
                BOOL valid = [validOrientations() containsObject:value];
                int rc = valid ? postDeviceState(@"orientation-picker-control", @"enum", value) : 1;
                if (reqId) emitJson(@{ @"reqId": reqId, @"ok": @(rc == 0) });
            } else if ([type isEqualToString:@"hinge-angle"]) {
                double deg = 0;
                BOOL ok = readHingeAngle(&deg);
                if (reqId) {
                    if (ok) emitJson(@{ @"reqId": reqId, @"ok": @YES, @"degrees": @(deg) });
                    else emitJson(@{ @"reqId": reqId, @"ok": @NO });
                }
            } else if ([type isEqualToString:@"touchscreens"]) {
                NSMutableArray *list = [NSMutableArray array];
                for (NSDictionary *p in enumerateTouchscreens()) {
                    [list addObject:@{
                        @"displayUUID": p[@"displayUUID"] ?: @"",
                        @"product": p[@"Product"] ?: @"",
                    }];
                }
                if (reqId) emitJson(@{ @"reqId": reqId, @"ok": @YES, @"touchscreens": list });
            } else if (reqId) {
                emitJson(@{ @"reqId": reqId, @"ok": @NO, @"error": @"unknown command" });
            }
        }
    }

    for (DuoTouchscreenClone *clone in clones.allValues) {
        [clone cancelWithDrain:NO];
    }
    [clones removeAllObjects];
    return 0;
}

#pragma mark - Entry point

static int usage(void) {
    fprintf(stderr,
            "usage: sim-duo-helper hinge <degrees>\n"
            "       sim-duo-helper hinge-angle\n"
            "       sim-duo-helper hinge-sweep <from> <to> <seconds>\n"
            "       sim-duo-helper orientation <portrait|pud|landscape-left|landscape-right|faceup|facedown>\n"
            "       sim-duo-helper touchscreens\n"
            "       sim-duo-helper tap <displayUUID> <nx> <ny> [hold-seconds]\n"
            "       sim-duo-helper swipe <displayUUID> <nx1> <ny1> <nx2> <ny2> [seconds]\n"
            "       sim-duo-helper daemon\n");
    return 64;
}

int main(int argc, const char **argv) {
    @autoreleasepool {
        if (argc < 2) return usage();
        NSString *command = @(argv[1]);

        if ([command isEqualToString:@"daemon"]) {
            return runDaemon();
        }
        if ([command isEqualToString:@"hinge"] && argc == 3) {
            double degrees = fmin(fmax(atof(argv[2]), 0.0), 180.0);
            return postDeviceState(@"hinge-slider-control", @"range", @(degrees));
        }
        if ([command isEqualToString:@"hinge-angle"] && argc == 2) {
            double deg = 0;
            if (!readHingeAngle(&deg)) {
                fprintf(stderr, "sim-duo-helper: no hinge angle available\n");
                return 1;
            }
            printf("%.1f\n", deg);
            return 0;
        }
        if ([command isEqualToString:@"hinge-sweep"] && argc == 5) {
            double from = fmin(fmax(atof(argv[2]), 0.0), 180.0);
            double to = fmin(fmax(atof(argv[3]), 0.0), 180.0);
            return sweepHinge(from, to, fmax(atof(argv[4]), 0.05));
        }
        if ([command isEqualToString:@"orientation"] && argc == 3) {
            NSString *value = @(argv[2]);
            if (![validOrientations() containsObject:value]) return usage();
            return postDeviceState(@"orientation-picker-control", @"enum", value);
        }
        if ([command isEqualToString:@"touchscreens"] && argc == 2) {
            for (NSDictionary *props in enumerateTouchscreens()) {
                printf("%s %s\n", [props[@"displayUUID"] UTF8String], [props[@"Product"] UTF8String]);
            }
            return 0;
        }
        if ([command isEqualToString:@"tap"] && (argc == 5 || argc == 6)) {
            return cmdTap(@(argv[2]), clamp01(atof(argv[3])), clamp01(atof(argv[4])),
                          argc == 6 ? fmax(atof(argv[5]), 0.02) : 0.08);
        }
        if ([command isEqualToString:@"swipe"] && (argc == 7 || argc == 8)) {
            return cmdSwipe(@(argv[2]), clamp01(atof(argv[3])), clamp01(atof(argv[4])),
                            clamp01(atof(argv[5])), clamp01(atof(argv[6])),
                            argc == 8 ? fmax(atof(argv[7]), 0.05) : 0.3);
        }
        return usage();
    }
}
