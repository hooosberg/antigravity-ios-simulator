// sim-mute.m
//
// Mutes ONLY the target booted iOS Simulator's audio output on macOS via
// CoreAudio Process Tap (AudioHardwareCreateProcessTap + CATapMuted), leaving
// Mac system volume and all other applications completely unaffected.
//
// Usage:
//   sim-mute [--udid <SIMULATOR_UDID>]
//
// Emits newline-delimited JSON status on stdout:
//   {"event":"ready","muted":true,"tapped":N,"waiting":false}
//   {"event":"updated","tapped":N}
//   {"event":"error","status":-50,"fourcc":"....","message":"..."}
//
// Diagnostics on stderr. Cleanly destroys the tap and restores simulator audio
// on SIGTERM, SIGINT, parent pipe stdin EOF, or orphan detection.

#import <Foundation/Foundation.h>
#import <CoreAudio/CoreAudio.h>
#import <CoreAudio/AudioHardwareTapping.h>
#import <CoreAudio/CATapDescription.h>
#import <libproc.h>
#import <signal.h>
#import <string.h>
#import <sys/stat.h>
#import <sys/sysctl.h>
#import <unistd.h>

static void elog(NSString *fmt, ...) {
    va_list a;
    va_start(a, fmt);
    NSString *s = [[NSString alloc] initWithFormat:fmt arguments:a];
    va_end(a);
    NSData *d = [[s stringByAppendingString:@"\n"] dataUsingEncoding:NSUTF8StringEncoding];
    [[NSFileHandle fileHandleWithStandardError] writeData:d];
}

static void emitJson(NSDictionary *obj) {
    NSError *err = nil;
    NSData *data = [NSJSONSerialization dataWithJSONObject:obj options:0 error:&err];
    if (!data) return;
    fwrite(data.bytes, 1, data.length, stdout);
    fputc('\n', stdout);
    fflush(stdout);
}

static NSString *fourCCString(OSStatus st) {
    uint32_t v = (uint32_t)st;
    char buf[5];
    buf[0] = (char)((v >> 24) & 0xff);
    buf[1] = (char)((v >> 16) & 0xff);
    buf[2] = (char)((v >> 8) & 0xff);
    buf[3] = (char)(v & 0xff);
    buf[4] = '\0';
    for (int i = 0; i < 4; i++) {
        unsigned char c = (unsigned char)buf[i];
        if (c < 32 || c > 126) {
            return [NSString stringWithFormat:@"%d", (int)st];
        }
    }
    return [NSString stringWithUTF8String:buf] ?: [NSString stringWithFormat:@"%d", (int)st];
}

// ───────────────────────────────────────────────────────────────────────────
// Target simulator PID discovery (launchd_sim + descendants + device path)
// ───────────────────────────────────────────────────────────────────────────

static BOOL procArgsContainString(pid_t pid, const char *needle) {
    if (!needle || !needle[0]) return YES;
    int argmax = 0;
    size_t size = sizeof(argmax);
    int mibMax[2] = { CTL_KERN, KERN_ARGMAX };
    if (sysctl(mibMax, 2, &argmax, &size, NULL, 0) != 0 || argmax <= 0) {
        argmax = 65536;
    }
    if (argmax > 262144) argmax = 262144;

    char *buf = malloc((size_t)argmax);
    if (!buf) return NO;

    int mib[3] = { CTL_KERN, KERN_PROCARGS2, pid };
    size_t len = (size_t)argmax;
    if (sysctl(mib, 3, buf, &len, NULL, 0) != 0 || len <= sizeof(int)) {
        free(buf);
        return NO;
    }

    int argc = 0;
    memcpy(&argc, buf, sizeof(int));
    if (argc < 0 || argc > 1024) argc = 64;

    size_t pos = sizeof(int);
    // Skip executable path
    while (pos < len && buf[pos] != '\0') pos++;
    // Skip NUL padding between exec_path and argv[0]
    while (pos < len && buf[pos] == '\0') pos++;

    BOOL found = NO;
    for (int i = 0; i < argc && pos < len; i++) {
        const char *arg = buf + pos;
        size_t slen = strnlen(arg, len - pos);
        if (strstr(arg, needle) != NULL) {
            found = YES;
            break;
        }
        pos += slen + 1;
    }

    free(buf);
    return found;
}

static NSSet<NSNumber *> *findSimulatorPIDs(NSString *targetUdid) {
    int byteCount = proc_listallpids(NULL, 0);
    if (byteCount <= 0) return [NSSet set];

    int cap = byteCount * 2;
    pid_t *pids = calloc((size_t)cap, sizeof(pid_t));
    if (!pids) return [NSSet set];

    int filledBytes = proc_listallpids(pids, cap * (int)sizeof(pid_t));
    int count = filledBytes > 0 ? filledBytes : 0;

    NSMutableDictionary<NSNumber *, NSNumber *> *ppidMap = [NSMutableDictionary dictionaryWithCapacity:(NSUInteger)count];
    NSMutableSet<NSNumber *> *launchdRoots = [NSMutableSet set];
    NSMutableSet<NSNumber *> *matched = [NSMutableSet set];

    const char *udidUtf8 = targetUdid.length ? targetUdid.UTF8String : NULL;
    NSString *deviceMarker = targetUdid.length ? [NSString stringWithFormat:@"/CoreSimulator/Devices/%@/", targetUdid] : nil;

    for (int i = 0; i < count; i++) {
        pid_t pid = pids[i];
        if (pid <= 1) continue;

        struct proc_bsdinfo info;
        if (proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, &info, sizeof(info)) == (int)sizeof(info)) {
            ppidMap[@(pid)] = @(info.pbi_ppid);
        }

        char pathBuf[PROC_PIDPATHINFO_MAXSIZE];
        int pathLen = proc_pidpath(pid, pathBuf, sizeof(pathBuf));
        NSString *exePath = pathLen > 0 ? [NSString stringWithUTF8String:pathBuf] : nil;

        BOOL isLaunchdSim = NO;
        if (exePath && [exePath.lastPathComponent isEqualToString:@"launchd_sim"]) {
            isLaunchdSim = YES;
        } else if (strncmp(info.pbi_comm, "launchd_sim", MAXCOMLEN) == 0) {
            isLaunchdSim = YES;
        }

        if (isLaunchdSim) {
            if (!udidUtf8 || procArgsContainString(pid, udidUtf8)) {
                [launchdRoots addObject:@(pid)];
                [matched addObject:@(pid)];
            }
        } else if (deviceMarker && exePath && [exePath containsString:deviceMarker]) {
            [matched addObject:@(pid)];
        }
    }

    if (launchdRoots.count > 0) {
        for (NSNumber *pidNum in ppidMap.allKeys) {
            if ([matched containsObject:pidNum]) continue;
            NSNumber *cur = pidNum;
            for (int depth = 0; depth < 16; depth++) {
                NSNumber *parent = ppidMap[cur];
                if (!parent || parent.intValue <= 1) break;
                if ([launchdRoots containsObject:parent]) {
                    [matched addObject:pidNum];
                    break;
                }
                cur = parent;
            }
        }
    }

    free(pids);
    return matched;
}

static NSArray<NSNumber *> *findSimulatorAudioProcessObjects(NSSet<NSNumber *> *simPids) {
    if (simPids.count == 0) return @[];

    AudioObjectPropertyAddress listAddr = {
        kAudioHardwarePropertyProcessObjectList,
        kAudioObjectPropertyScopeGlobal,
        kAudioObjectPropertyElementMain
    };
    UInt32 dataSize = 0;
    OSStatus st = AudioObjectGetPropertyDataSize(kAudioObjectSystemObject, &listAddr, 0, NULL, &dataSize);
    if (st != noErr || dataSize < sizeof(AudioObjectID)) {
        return @[];
    }

    UInt32 procCount = dataSize / (UInt32)sizeof(AudioObjectID);
    AudioObjectID *procObjs = malloc(dataSize);
    if (!procObjs) return @[];

    st = AudioObjectGetPropertyData(kAudioObjectSystemObject, &listAddr, 0, NULL, &dataSize, procObjs);
    if (st != noErr) {
        free(procObjs);
        return @[];
    }

    procCount = dataSize / (UInt32)sizeof(AudioObjectID);
    NSMutableArray<NSNumber *> *hits = [NSMutableArray array];
    AudioObjectPropertyAddress pidAddr = {
        kAudioProcessPropertyPID,
        kAudioObjectPropertyScopeGlobal,
        kAudioObjectPropertyElementMain
    };

    for (UInt32 i = 0; i < procCount; i++) {
        AudioObjectID obj = procObjs[i];
        pid_t pid = 0;
        UInt32 pidSize = sizeof(pid);
        if (AudioObjectGetPropertyData(obj, &pidAddr, 0, NULL, &pidSize, &pid) == noErr && pid > 0) {
            if ([simPids containsObject:@(pid)]) {
                [hits addObject:@((unsigned int)obj)];
            }
        }
    }

    free(procObjs);
    [hits sortUsingSelector:@selector(compare:)];
    return hits;
}

// ───────────────────────────────────────────────────────────────────────────
// Tap + Private Aggregate Device Lifecycle
// ───────────────────────────────────────────────────────────────────────────

static NSString *gTargetUdid = @"";
static dispatch_queue_t gWorkQueue = nil;
static dispatch_queue_t gIOQueue = nil;
static AudioObjectID gTapID = kAudioObjectUnknown;
static AudioObjectID gAggDeviceID = kAudioObjectUnknown;
static AudioDeviceIOProcID gIOProcID = NULL;
static NSArray<NSNumber *> *gLastProcObjs = nil;
static NSUUID *gTapUUID = nil;
static BOOL gReadyEmitted = NO;
static pid_t gInitialPPID = 0;

static void destroyTap(void) {
    if (gAggDeviceID != kAudioObjectUnknown) {
        if (gIOProcID != NULL) {
            AudioDeviceStop(gAggDeviceID, gIOProcID);
            AudioDeviceDestroyIOProcID(gAggDeviceID, gIOProcID);
            gIOProcID = NULL;
        }
        AudioHardwareDestroyAggregateDevice(gAggDeviceID);
        gAggDeviceID = kAudioObjectUnknown;
    }
    if (gTapID != kAudioObjectUnknown) {
        AudioHardwareDestroyProcessTap(gTapID);
        gTapID = kAudioObjectUnknown;
    }
}

static NSString *readTapUID(AudioObjectID tapID) {
    AudioObjectPropertyAddress uidAddr = {
        kAudioTapPropertyUID,
        kAudioObjectPropertyScopeGlobal,
        kAudioObjectPropertyElementMain
    };
    CFStringRef cfUid = NULL;
    UInt32 sz = sizeof(cfUid);
    if (AudioObjectGetPropertyData(tapID, &uidAddr, 0, NULL, &sz, &cfUid) == noErr && cfUid != NULL) {
        return (__bridge_transfer NSString *)cfUid;
    }
    return nil;
}

static BOOL applyProcessObjects(NSArray<NSNumber *> *objs, BOOL initial) {
    if (objs.count == 0) {
        BOOL changed = (gTapID != kAudioObjectUnknown) || (gLastProcObjs.count > 0);
        destroyTap();
        gLastProcObjs = @[];
        if (initial && !gReadyEmitted) {
            gReadyEmitted = YES;
            emitJson(@{ @"event": @"ready", @"muted": @YES, @"tapped": @0, @"waiting": @YES });
        } else if (changed) {
            emitJson(@{ @"event": @"updated", @"tapped": @0 });
        }
        return YES;
    }

    if (gTapID != kAudioObjectUnknown && gLastProcObjs && [objs isEqualToArray:gLastProcObjs]) {
        return YES;
    }

    if (!gTapUUID) {
        gTapUUID = [NSUUID UUID];
    }

    CATapDescription *desc = [[CATapDescription alloc] initStereoMixdownOfProcesses:objs];
    desc.name = @"Antigravity iOS Simulator Mute";
    desc.UUID = gTapUUID;
    desc.privateTap = YES;
    desc.muteBehavior = CATapMuted;

    if (gTapID != kAudioObjectUnknown) {
        AudioObjectPropertyAddress descAddr = {
            kAudioTapPropertyDescription,
            kAudioObjectPropertyScopeGlobal,
            kAudioObjectPropertyElementMain
        };
        __unsafe_unretained CATapDescription *rawDesc = desc;
        OSStatus updSt = AudioObjectSetPropertyData(gTapID, &descAddr, 0, NULL, (UInt32)sizeof(rawDesc), &rawDesc);
        if (updSt == noErr) {
            gLastProcObjs = objs;
            emitJson(@{ @"event": @"updated", @"tapped": @(objs.count) });
            return YES;
        }
        elog(@"[sim-mute] in-place tap update returned %d (%@), recreating tap", (int)updSt, fourCCString(updSt));
        destroyTap();
    }

    OSStatus st = AudioHardwareCreateProcessTap(desc, &gTapID);
    if (st != noErr || gTapID == kAudioObjectUnknown) {
        gTapID = kAudioObjectUnknown;
        emitJson(@{
            @"event": @"error",
            @"status": @((int)st),
            @"fourcc": fourCCString(st),
            @"message": [NSString stringWithFormat:@"AudioHardwareCreateProcessTap 失败 (%@)", fourCCString(st)]
        });
        return NO;
    }

    NSString *tapUID = readTapUID(gTapID) ?: gTapUUID.UUIDString;
    if (tapUID.length > 0) {
        NSDictionary *aggDesc = @{
            @kAudioAggregateDeviceNameKey: @"Antigravity Sim Mute Sink",
            @kAudioAggregateDeviceUIDKey: [NSString stringWithFormat:@"com.antigravity.sim-mute.%@", NSUUID.UUID.UUIDString],
            @kAudioAggregateDeviceIsPrivateKey: @YES,
            @kAudioAggregateDeviceIsStackedKey: @NO,
            @kAudioAggregateDeviceTapAutoStartKey: @YES,
            @kAudioAggregateDeviceTapListKey: @[
                @{
                    @kAudioSubTapUIDKey: tapUID,
                    @kAudioSubTapDriftCompensationKey: @NO
                }
            ]
        };

        AudioObjectID aggID = kAudioObjectUnknown;
        OSStatus aggSt = AudioHardwareCreateAggregateDevice((__bridge CFDictionaryRef)aggDesc, &aggID);
        if (aggSt == noErr && aggID != kAudioObjectUnknown) {
            gAggDeviceID = aggID;
            OSStatus ioSt = AudioDeviceCreateIOProcIDWithBlock(
                &gIOProcID,
                gAggDeviceID,
                gIOQueue,
                ^(const AudioTimeStamp *inNow,
                  const AudioBufferList *inInputData,
                  const AudioTimeStamp *inInputTime,
                  AudioBufferList *outOutputData,
                  const AudioTimeStamp *inOutputTime) {
                    (void)inNow;
                    (void)inInputData;
                    (void)inInputTime;
                    (void)outOutputData;
                    (void)inOutputTime;
                });
            if (ioSt == noErr && gIOProcID != NULL) {
                OSStatus startSt = AudioDeviceStart(gAggDeviceID, gIOProcID);
                if (startSt != noErr) {
                    elog(@"[sim-mute] WARN AudioDeviceStart failed: %d (%@)", (int)startSt, fourCCString(startSt));
                }
            } else {
                elog(@"[sim-mute] WARN AudioDeviceCreateIOProcIDWithBlock failed: %d (%@)", (int)ioSt, fourCCString(ioSt));
            }
        } else {
            elog(@"[sim-mute] WARN AudioHardwareCreateAggregateDevice failed: %d (%@)", (int)aggSt, fourCCString(aggSt));
        }
    }

    gLastProcObjs = objs;
    if (!gReadyEmitted) {
        gReadyEmitted = YES;
        emitJson(@{ @"event": @"ready", @"muted": @YES, @"tapped": @(objs.count), @"waiting": @NO });
    } else {
        emitJson(@{ @"event": @"updated", @"tapped": @(objs.count) });
    }
    elog(@"[sim-mute] tap active udid=%@ objs=%lu", gTargetUdid.length ? gTargetUdid : @"any", (unsigned long)objs.count);
    return YES;
}

static BOOL syncTap(BOOL initial) {
    NSSet<NSNumber *> *simPids = findSimulatorPIDs(gTargetUdid);
    NSArray<NSNumber *> *objs = findSimulatorAudioProcessObjects(simPids);
    return applyProcessObjects(objs, initial);
}

static void shutdownAndExit(int code) {
    destroyTap();
    exit(code);
}

int main(int argc, const char *argv[]) {
    @autoreleasepool {
        for (int i = 1; i < argc; i++) {
            if (strcmp(argv[i], "--udid") == 0 && i + 1 < argc) {
                gTargetUdid = [NSString stringWithUTF8String:argv[++i]] ?: @"";
            }
        }

        gInitialPPID = getppid();
        gWorkQueue = dispatch_queue_create("com.antigravity.sim-mute.work", DISPATCH_QUEUE_SERIAL);
        gIOQueue = dispatch_queue_create("com.antigravity.sim-mute.io", DISPATCH_QUEUE_SERIAL);
        gLastProcObjs = @[];

        signal(SIGTERM, SIG_IGN);
        signal(SIGINT, SIG_IGN);
        signal(SIGPIPE, SIG_IGN);

        dispatch_source_t sigTermSrc = dispatch_source_create(DISPATCH_SOURCE_TYPE_SIGNAL, SIGTERM, 0, gWorkQueue);
        dispatch_source_set_event_handler(sigTermSrc, ^{
            shutdownAndExit(0);
        });
        dispatch_resume(sigTermSrc);

        dispatch_source_t sigIntSrc = dispatch_source_create(DISPATCH_SOURCE_TYPE_SIGNAL, SIGINT, 0, gWorkQueue);
        dispatch_source_set_event_handler(sigIntSrc, ^{
            shutdownAndExit(0);
        });
        dispatch_resume(sigIntSrc);

        // Watch stdin EOF when spawned with a pipe from main.mjs so crashes never leave a stuck tap
        struct stat stIn;
        dispatch_source_t stdinSrc = nil;
        if (fstat(STDIN_FILENO, &stIn) == 0 && (S_ISFIFO(stIn.st_mode) || isatty(STDIN_FILENO))) {
            stdinSrc = dispatch_source_create(DISPATCH_SOURCE_TYPE_READ, (uintptr_t)STDIN_FILENO, 0, gWorkQueue);
            dispatch_source_set_event_handler(stdinSrc, ^{
                char buf[256];
                ssize_t n = read(STDIN_FILENO, buf, sizeof(buf));
                if (n == 0 || (n < 0 && errno != EAGAIN && errno != EINTR)) {
                    elog(@"[sim-mute] stdin EOF, releasing tap");
                    shutdownAndExit(0);
                }
            });
            dispatch_resume(stdinSrc);
        }

        // Initial synchronous probe on work queue
        __block BOOL initialOK = NO;
        dispatch_sync(gWorkQueue, ^{
            initialOK = syncTap(YES);
        });
        if (!initialOK) {
            dispatch_sync(gWorkQueue, ^{
                destroyTap();
            });
            return 1;
        }

        // Track CoreAudio process list changes dynamically
        AudioObjectPropertyAddress procListAddr = {
            kAudioHardwarePropertyProcessObjectList,
            kAudioObjectPropertyScopeGlobal,
            kAudioObjectPropertyElementMain
        };
        AudioObjectAddPropertyListenerBlock(
            kAudioObjectSystemObject,
            &procListAddr,
            gWorkQueue,
            ^(UInt32 inNumberAddresses, const AudioObjectPropertyAddress *inAddresses) {
                (void)inNumberAddresses;
                (void)inAddresses;
                syncTap(NO);
            });

        // Fallback periodic rescan + parent orphan detection
        dispatch_source_t timerSrc = dispatch_source_create(DISPATCH_SOURCE_TYPE_TIMER, 0, 0, gWorkQueue);
        dispatch_source_set_timer(
            timerSrc,
            dispatch_time(DISPATCH_TIME_NOW, (int64_t)(1.5 * NSEC_PER_SEC)),
            (uint64_t)(1.5 * NSEC_PER_SEC),
            (uint64_t)(0.25 * NSEC_PER_SEC));
        dispatch_source_set_event_handler(timerSrc, ^{
            pid_t curPPID = getppid();
            if (curPPID == 1 || (gInitialPPID > 1 && curPPID != gInitialPPID)) {
                elog(@"[sim-mute] parent exited, releasing tap");
                shutdownAndExit(0);
            }
            if (!syncTap(NO)) {
                shutdownAndExit(1);
            }
        });
        dispatch_resume(timerSrc);

        dispatch_main();
    }
    return 0;
}
