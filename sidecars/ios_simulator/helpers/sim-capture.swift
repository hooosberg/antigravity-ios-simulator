// sim-capture.swift
//
// Headless mirror of the booted iOS Simulator device.
// Uses CoreSimulator private API (SimServiceContext / SimDeviceIOClient /
// SimDisplayIOSurfaceRenderable) to read the device framebuffer's IOSurface
// directly, with no Simulator.app window required.
//
// v2.0 performance & leak-prevention architecture:
// - Decouples CoreSimulator XPC callbacks from JPEG encoding via a dedicated
//   serial encode queue with drop-frame backpressure (prevents XPC/IOSurface
//   deadlocks and ?E zombie processes).
// - GPU downscales full-retina surfaces (e.g. 1320x2868) to a crisp sidebar
//   resolution (default maxEdge=760px) before JPEG encoding (~4x faster, ~70%
//   less pipe/memory bandwidth).
// - Source-side FPS throttling (default 30fps, dynamically adjustable via stdin).
// - Periodic lightweight stderr heartbeats so main.mjs distinguishes an idle
//   static screen from a dead helper without ever killing healthy streams.
// - Exits cleanly on stdin EOF, SIGTERM, SIGINT, or orphan detection (ppid==1)
//   with a hard _exit watchdog so IOSurface clients are never stranded.
//
// Supports stdin NDJSON commands from main.mjs:
//   {"type":"select-display","udid":"...","pixelWidth":1206,"pixelHeight":2622}
//   {"type":"config","maxFps":30,"maxEdge":760,"quality":0.62}
//   {"type":"auto"}
//   {"type":"quit"}
//
// Streams length-prefixed JPEGs to stdout:
//   [u32 big-endian length][JPEG bytes]
//
// Compile:
//   swiftc -O -F /Library/Developer/PrivateFrameworks \
//     -framework CoreImage -framework Foundation -framework IOSurface \
//     sim-capture.swift -o sim-capture

import Foundation
import CoreImage
import CoreGraphics
import IOSurface
import ImageIO
import UniformTypeIdentifiers
import Darwin

func eprint(_ s: String) {
    if let data = (s + "\n").data(using: .utf8) {
        try? FileHandle.standardError.write(contentsOf: data)
    }
}

func emitStatus(_ dict: [String: Any]) {
    if let data = try? JSONSerialization.data(withJSONObject: dict),
       let s = String(data: data, encoding: .utf8) {
        eprint("[sim-capture] " + s)
    }
}

// MARK: - Runtime Tuning Config

final class CaptureConfig {
    private let lock = NSLock()
    private var _maxFps: Double = 30.0
    private var _maxEdge: CGFloat = 760.0
    private var _quality: Double = 0.62

    var maxFps: Double {
        lock.lock(); defer { lock.unlock() }
        return _maxFps
    }
    var maxEdge: CGFloat {
        lock.lock(); defer { lock.unlock() }
        return _maxEdge
    }
    var quality: Double {
        lock.lock(); defer { lock.unlock() }
        return _quality
    }

    func update(maxFps: Double?, maxEdge: CGFloat?, quality: Double?) {
        lock.lock(); defer { lock.unlock() }
        if let f = maxFps, f.isFinite {
            _maxFps = min(max(f, 5.0), 60.0)
        }
        if let e = maxEdge, e.isFinite {
            _maxEdge = min(max(e, 360.0), 1600.0)
        }
        if let q = quality, q.isFinite {
            _quality = min(max(q, 0.35), 0.90)
        }
    }
}

let gConfig = CaptureConfig()
var gShuttingDown = false

// MARK: - dlopen private framework

let CS_PATH = "/Library/Developer/PrivateFrameworks/CoreSimulator.framework/CoreSimulator"
private let dlLoaded: Bool = {
    if dlopen(CS_PATH, RTLD_NOW) == nil {
        eprint("[sim-capture] FAIL dlopen CoreSimulator")
        exit(2)
    }
    return true
}()

func simServiceContextClass() -> NSObject.Type {
    _ = dlLoaded
    guard let cls = NSClassFromString("SimServiceContext") as? NSObject.Type else {
        eprint("[sim-capture] FAIL SimServiceContext missing")
        exit(2)
    }
    return cls
}

func renderableProtocol() -> Protocol {
    _ = dlLoaded
    guard let proto = NSProtocolFromString("SimDisplayIOSurfaceRenderable") else {
        eprint("[sim-capture] FAIL SimDisplayIOSurfaceRenderable missing")
        exit(2)
    }
    return proto
}

func developerDir() -> String {
    let p = Process()
    p.launchPath = "/usr/bin/xcode-select"
    p.arguments = ["-p"]
    let pipe = Pipe()
    p.standardOutput = pipe
    do { try p.run() } catch { return "/Applications/Xcode.app/Contents/Developer" }
    p.waitUntilExit()
    let s = String(data: pipe.fileHandleForReading.readDataToEndOfFile(), encoding: .utf8) ?? ""
    let trimmed = s.trimmingCharacters(in: .whitespacesAndNewlines)
    return trimmed.isEmpty ? "/Applications/Xcode.app/Contents/Developer" : trimmed
}

// MARK: - Bootstrap SimServiceContext + DeviceSet

func bootstrap() -> AnyObject? {
    let SimServiceContext = simServiceContextClass()
    let sel = NSSelectorFromString("sharedServiceContextForDeveloperDir:error:")
    typealias Sig = @convention(c) (AnyObject, Selector, NSString,
        AutoreleasingUnsafeMutablePointer<NSError?>) -> AnyObject?
    guard let imp = SimServiceContext.method(for: sel) else { return nil }
    let fn = unsafeBitCast(imp, to: Sig.self)
    var err: NSError? = nil
    let ctx = withUnsafeMutablePointer(to: &err) { ep -> AnyObject? in
        fn(SimServiceContext, sel, developerDir() as NSString, AutoreleasingUnsafeMutablePointer(ep))
    }
    if ctx == nil { eprint("[sim-capture] sharedServiceContext err: \(String(describing: err))") }
    return ctx
}

func defaultDeviceSet(_ ctx: AnyObject) -> AnyObject? {
    let sel = NSSelectorFromString("defaultDeviceSetWithError:")
    typealias Sig = @convention(c) (AnyObject, Selector,
        AutoreleasingUnsafeMutablePointer<NSError?>) -> AnyObject?
    guard let imp = (ctx as! NSObject).method(for: sel) else { return nil }
    let fn = unsafeBitCast(imp, to: Sig.self)
    var err: NSError? = nil
    let ds = withUnsafeMutablePointer(to: &err) { ep -> AnyObject? in
        fn(ctx, sel, AutoreleasingUnsafeMutablePointer(ep))
    }
    if ds == nil { eprint("[sim-capture] defaultDeviceSet err: \(String(describing: err))") }
    return ds
}

func bootedDevice(_ deviceSet: AnyObject, preferredUDID: String?) -> NSObject? {
    guard let devices = (deviceSet as AnyObject).value(forKey: "devices") as? NSArray else { return nil }
    var firstBooted: NSObject? = nil
    let preferredUpper = preferredUDID?.trimmingCharacters(in: .whitespacesAndNewlines).uppercased()
    for d in devices {
        let dev = d as AnyObject
        let state = (dev.value(forKey: "state") as? NSNumber)?.intValue ?? -1
        guard state == 3 /* booted */, let obj = dev as? NSObject else { continue }
        if firstBooted == nil { firstBooted = obj }
        if let preferredUpper, !preferredUpper.isEmpty,
           let udid = (dev.value(forKey: "UDID") as? NSUUID)?.uuidString.uppercased(),
           udid == preferredUpper {
            return obj
        }
    }
    return firstBooted
}

// MARK: - Locate target display descriptor

struct DisplayCandidate {
    let descriptor: NSObject
    let width: Int
    let height: Int
}

func displayCandidates(_ device: NSObject) -> [DisplayCandidate] {
    guard let io = device.value(forKey: "io") as? NSObject,
          let ports = io.value(forKey: "ioPorts") as? NSArray else { return [] }
    let descSel = NSSelectorFromString("descriptor")
    let surfSel = NSSelectorFromString("framebufferSurface")
    let proto = renderableProtocol()
    typealias DescFn = @convention(c) (AnyObject, Selector) -> AnyObject?
    var out: [DisplayCandidate] = []
    for p in ports {
        let port = p as! NSObject
        guard let imp = port.method(for: descSel) else { continue }
        let fn = unsafeBitCast(imp, to: DescFn.self)
        guard let desc = fn(port, descSel) as? NSObject else { continue }
        if !desc.conforms(to: proto) { continue }
        guard let s = desc.perform(surfSel)?.takeUnretainedValue(),
              CFGetTypeID(s) == IOSurfaceGetTypeID() else { continue }
        let surf = unsafeBitCast(s, to: IOSurfaceRef.self) as IOSurface
        let w = IOSurfaceGetWidth(surf)
        let h = IOSurfaceGetHeight(surf)
        guard w > 0, h > 0 else { continue }
        out.append(DisplayCandidate(descriptor: desc, width: w, height: h))
    }
    return out
}

func isVirtualNonIntegratedScreen(width: Int, height: Int) -> Bool {
    return (width == 7680 && height == 4320) || (width == 4320 && height == 7680) ||
           (width == 720 && height == 480) || (width == 480 && height == 720)
}

func findDisplayDescriptor(_ device: NSObject, targetWidth: Int, targetHeight: Int) -> DisplayCandidate? {
    let candidates = displayCandidates(device)
    guard !candidates.isEmpty else { return nil }

    if targetWidth > 0 && targetHeight > 0 {
        if let exact = candidates.first(where: { $0.width == targetWidth && $0.height == targetHeight }) {
            return exact
        }
        if let swapped = candidates.first(where: { $0.width == targetHeight && $0.height == targetWidth }) {
            return swapped
        }
    }

    let integrated = candidates.filter { !isVirtualNonIntegratedScreen(width: $0.width, height: $0.height) }
    let pool = integrated.isEmpty ? candidates : integrated
    return pool.max { ($0.width * $0.height) < ($1.width * $1.height) }
}

// MARK: - Stream

final class Stream {
    let descriptor: NSObject
    let device: NSObject
    let ciContext = CIContext(options: [
        .useSoftwareRenderer: false,
        .cacheIntermediates: false,
    ])
    let colorSpace = CGColorSpaceCreateDeviceRGB()
    let stdout = FileHandle.standardOutput
    let encodeQueue = DispatchQueue(label: "com.ios-sim-pane.capture.encode", qos: .userInitiated)
    let stateLock = NSLock()
    let callbackUUID: NSUUID
    let damageCallbackUUID: NSUUID

    var registered = false
    var damageRegistered = false
    var stopped = false
    var encoding = false
    var pendingTrailingEncode = false
    var trailingScheduled = false
    var lastEncodeTime: CFTimeInterval = 0
    var width: Int = 0
    var height: Int = 0

    init(descriptor: NSObject, device: NSObject) {
        self.descriptor = descriptor
        self.device = device
        self.callbackUUID = NSUUID()
        self.damageCallbackUUID = NSUUID()
    }

    func start() {
        let initial: AnyObject? = descriptor.perform(NSSelectorFromString("framebufferSurface"))?.takeUnretainedValue()
        if let s = initial, CFGetTypeID(s) == IOSurfaceGetTypeID() {
            let surf = unsafeBitCast(s, to: IOSurfaceRef.self) as IOSurface
            width = IOSurfaceGetWidth(surf)
            height = IOSurfaceGetHeight(surf)
            emitStreamStarted()
            scheduleEncode(surface: surf, forceImmediate: true)
        } else {
            eprint("[sim-capture] no initial framebufferSurface")
        }

        let regSel = NSSelectorFromString("registerCallbackWithUUID:ioSurfacesChangeCallback:")
        typealias RegSig = @convention(c) (AnyObject, Selector, NSUUID,
            @convention(block) (AnyObject?, AnyObject?) -> Void) -> Void
        if let imp = descriptor.method(for: regSel) {
            let fn = unsafeBitCast(imp, to: RegSig.self)
            let block: @convention(block) (AnyObject?, AnyObject?) -> Void = { [weak self] _, new in
                guard let self = self, !self.isStopped(), let n = new,
                      CFGetTypeID(n) == IOSurfaceGetTypeID() else { return }
                let surf = unsafeBitCast(n, to: IOSurfaceRef.self) as IOSurface
                self.scheduleEncode(surface: surf, forceImmediate: false)
            }
            fn(descriptor, regSel, callbackUUID, block)
            registered = true
        } else {
            eprint("[sim-capture] FAIL no register selector")
        }

        let damageSel = NSSelectorFromString("registerCallbackWithUUID:damageRectanglesCallback:")
        typealias DamSig = @convention(c) (AnyObject, Selector, NSUUID,
            @convention(block) (AnyObject?) -> Void) -> Void
        if let imp = descriptor.method(for: damageSel) {
            let fn = unsafeBitCast(imp, to: DamSig.self)
            let block: @convention(block) (AnyObject?) -> Void = { [weak self] _ in
                guard let self = self, !self.isStopped() else { return }
                self.scheduleLatestFramebuffer()
            }
            fn(descriptor, damageSel, damageCallbackUUID, block)
            damageRegistered = true
        } else {
            eprint("[sim-capture] WARN no damage register selector")
        }
    }

    func isStopped() -> Bool {
        stateLock.lock(); defer { stateLock.unlock() }
        return stopped || gShuttingDown
    }

    func stop() {
        stateLock.lock()
        if stopped {
            stateLock.unlock()
            return
        }
        stopped = true
        let wasReg = registered
        let wasDam = damageRegistered
        registered = false
        damageRegistered = false
        stateLock.unlock()

        if wasReg {
            let sel = NSSelectorFromString("unregisterIOSurfacesChangeCallbackWithUUID:")
            typealias S = @convention(c) (AnyObject, Selector, NSUUID) -> Void
            if let imp = descriptor.method(for: sel) {
                let fn = unsafeBitCast(imp, to: S.self)
                fn(descriptor, sel, callbackUUID)
            }
        }
        if wasDam {
            let sel = NSSelectorFromString("unregisterDamageRectanglesCallbackWithUUID:")
            typealias S = @convention(c) (AnyObject, Selector, NSUUID) -> Void
            if let imp = descriptor.method(for: sel) {
                let fn = unsafeBitCast(imp, to: S.self)
                fn(descriptor, sel, damageCallbackUUID)
            }
        }
    }

    func emitStreamStarted() {
        emitStatus([
            "type": "stream-started",
            "pixelWidth": width,
            "pixelHeight": height,
            "pointWidth": width / 3,
            "pointHeight": height / 3,
            "scale": 3,
            "deviceUDID": (device.value(forKey: "UDID") as? NSUUID)?.uuidString ?? "?",
            "deviceName": (device.value(forKey: "name") as? String) ?? "?",
        ])
    }

    private func currentFramebufferSurface() -> IOSurface? {
        guard let s = descriptor.perform(NSSelectorFromString("framebufferSurface"))?.takeUnretainedValue(),
              CFGetTypeID(s) == IOSurfaceGetTypeID() else { return nil }
        return unsafeBitCast(s, to: IOSurfaceRef.self) as IOSurface
    }

    func scheduleLatestFramebuffer() {
        guard let surf = currentFramebufferSurface() else { return }
        scheduleEncode(surface: surf, forceImmediate: false)
    }

    func scheduleEncode(surface: IOSurface, forceImmediate: Bool) {
        let now = CFAbsoluteTimeGetCurrent()
        let minInterval = 1.0 / gConfig.maxFps

        stateLock.lock()
        if stopped || gShuttingDown {
            stateLock.unlock()
            return
        }
        if encoding {
            // Drop intermediate frame while busy; record that a trailing frame is needed
            pendingTrailingEncode = true
            stateLock.unlock()
            return
        }
        let elapsed = now - lastEncodeTime
        if !forceImmediate && elapsed < minInterval {
            // Throttle cleanly and ensure the final settled frame is always delivered
            pendingTrailingEncode = true
            if !trailingScheduled {
                trailingScheduled = true
                let delay = max(0.004, minInterval - elapsed)
                stateLock.unlock()
                encodeQueue.asyncAfter(deadline: .now() + delay) { [weak self] in
                    self?.drainTrailingIfNeeded()
                }
                return
            }
            stateLock.unlock()
            return
        }
        encoding = true
        pendingTrailingEncode = false
        lastEncodeTime = now
        stateLock.unlock()

        encodeQueue.async { [weak self] in
            self?.encodeAndWrite(surface: surface)
        }
    }

    private func drainTrailingIfNeeded() {
        stateLock.lock()
        trailingScheduled = false
        let shouldRun = pendingTrailingEncode && !encoding && !stopped && !gShuttingDown
        stateLock.unlock()
        if shouldRun, let surf = currentFramebufferSurface() {
            scheduleEncode(surface: surf, forceImmediate: true)
        }
    }

    private func encodeAndWrite(surface: IOSurface) {
        defer {
            var runTrailing = false
            stateLock.lock()
            encoding = false
            if pendingTrailingEncode && !stopped && !gShuttingDown && !trailingScheduled {
                trailingScheduled = true
                runTrailing = true
            }
            stateLock.unlock()
            if runTrailing {
                let minInterval = 1.0 / gConfig.maxFps
                let elapsed = CFAbsoluteTimeGetCurrent() - lastEncodeTime
                let delay = max(0.004, minInterval - elapsed)
                encodeQueue.asyncAfter(deadline: .now() + delay) { [weak self] in
                    self?.drainTrailingIfNeeded()
                }
            }
        }

        if isStopped() { return }

        autoreleasepool {
            let surfW = IOSurfaceGetWidth(surface)
            let surfH = IOSurfaceGetHeight(surface)
            if surfW <= 0 || surfH <= 0 { return }

            if surfW != width || surfH != height {
                width = surfW
                height = surfH
                emitStreamStarted()
            }

            var ci = CIImage(ioSurface: surface)
            let maxEdge = gConfig.maxEdge
            let shorter = CGFloat(min(surfW, surfH))
            if maxEdge > 0 && shorter > maxEdge {
                let scale = maxEdge / shorter
                ci = ci.transformed(by: CGAffineTransform(scaleX: scale, y: scale))
            }

            let opts: [CIImageRepresentationOption: Any] = [
                CIImageRepresentationOption(rawValue: kCGImageDestinationLossyCompressionQuality as String): gConfig.quality
            ]
            guard let jpeg = ciContext.jpegRepresentation(
                of: ci,
                colorSpace: colorSpace,
                options: opts
            ) else { return }

            if isStopped() { return }

            var lenBE = UInt32(jpeg.count).bigEndian
            var packet = Data(capacity: 4 + jpeg.count)
            withUnsafeBytes(of: &lenBE) { packet.append(contentsOf: $0) }
            packet.append(jpeg)
            do {
                try stdout.write(contentsOf: packet)
            } catch {
                // Parent pipe closed -> exit cleanly
                gShuttingDown = true
                _exit(0)
            }
        }
    }
}

// MARK: - Controller

final class CaptureController {
    let deviceSet: AnyObject
    let queue = DispatchQueue(label: "com.ios-sim-pane.capture.ctrl")
    var currentStream: Stream? = nil
    var currentDeviceUDID: String = ""
    var currentTargetKey: String = ""
    var preferredUDID: String? = nil
    var targetWidth: Int = 0
    var targetHeight: Int = 0
    var notifiedNoBoot = false

    init(deviceSet: AnyObject) {
        self.deviceSet = deviceSet
    }

    func applyCommand(_ cmd: [String: Any]) {
        guard let type = cmd["type"] as? String else { return }
        if type == "quit" {
            initiateGracefulShutdown()
            return
        }
        if type == "config" {
            let fps = (cmd["maxFps"] as? NSNumber)?.doubleValue
            let edge = ((cmd["maxEdge"] as? NSNumber)?.doubleValue).map { CGFloat($0) }
            let quality = (cmd["quality"] as? NSNumber)?.doubleValue
            gConfig.update(maxFps: fps, maxEdge: edge, quality: quality)
            return
        }
        queue.async {
            if gShuttingDown { return }
            if type == "select-display" {
                self.preferredUDID = cmd["udid"] as? String
                self.targetWidth = (cmd["pixelWidth"] as? NSNumber)?.intValue ?? 0
                self.targetHeight = (cmd["pixelHeight"] as? NSNumber)?.intValue ?? 0
                self.reconcileNow()
            } else if type == "auto" {
                self.preferredUDID = nil
                self.targetWidth = 0
                self.targetHeight = 0
                self.reconcileNow()
            } else if type == "refresh-frame" {
                self.currentStream?.scheduleLatestFramebuffer()
            }
        }
    }

    func reconcileNow() {
        if gShuttingDown { return }
        if let dev = bootedDevice(deviceSet, preferredUDID: preferredUDID) {
            let udid = (dev.value(forKey: "UDID") as? NSUUID)?.uuidString ?? "?"
            if let disp = findDisplayDescriptor(dev, targetWidth: targetWidth, targetHeight: targetHeight) {
                let desiredKey = "\(udid):\(disp.width)x\(disp.height):\(ObjectIdentifier(disp.descriptor).hashValue)"
                if currentStream == nil || udid != currentDeviceUDID || desiredKey != currentTargetKey {
                    currentStream?.stop()
                    currentStream = nil
                    let s = Stream(descriptor: disp.descriptor, device: dev)
                    s.start()
                    currentStream = s
                    currentDeviceUDID = udid
                    currentTargetKey = desiredKey
                    notifiedNoBoot = false
                }
            }
        } else {
            if currentStream != nil {
                eprint("[sim-capture] booted device gone")
                currentStream?.stop()
                currentStream = nil
                currentDeviceUDID = ""
                currentTargetKey = ""
            }
            if !notifiedNoBoot {
                emitStatus(["type": "no-booted-device"])
                notifiedNoBoot = true
            }
        }
    }

    func startPollingAndStdin() {
        // Low-frequency device reconciler + heartbeat + orphan watchdog
        DispatchQueue.global(qos: .utility).async {
            var tick = 0
            while !gShuttingDown {
                if getppid() == 1 {
                    initiateGracefulShutdown()
                    break
                }
                self.queue.sync {
                    self.reconcileNow()
                }
                let hasStream = (self.currentStream != nil)
                tick += 1
                if tick % 2 == 0 {
                    emitStatus([
                        "type": "heartbeat",
                        "streaming": hasStream,
                        "deviceUDID": self.currentDeviceUDID,
                    ])
                }
                Thread.sleep(forTimeInterval: hasStream ? 2.5 : 3.0)
            }
        }

        // stdin NDJSON command reader; EOF immediately triggers clean shutdown
        DispatchQueue.global(qos: .utility).async {
            let stdinHandle = FileHandle.standardInput
            var buffer = Data()
            while !gShuttingDown {
                let chunk = stdinHandle.availableData
                if chunk.isEmpty {
                    initiateGracefulShutdown()
                    break
                }
                buffer.append(chunk)
                while let nlRange = buffer.firstRange(of: Data([0x0A])) {
                    let lineData = buffer.subdata(in: 0..<nlRange.lowerBound)
                    buffer.removeSubrange(0..<nlRange.upperBound)
                    guard !lineData.isEmpty,
                          let obj = try? JSONSerialization.jsonObject(with: lineData) as? [String: Any] else { continue }
                    self.applyCommand(obj)
                }
            }
        }
    }

    func stopNonBlocking() {
        queue.async {
            self.currentStream?.stop()
            self.currentStream = nil
        }
    }
}

// MARK: - Main loop & deadlock-safe shutdown

signal(SIGPIPE, SIG_IGN)

guard let ctx = bootstrap() else { exit(2) }
guard let ds = defaultDeviceSet(ctx) else { exit(2) }

let controller = CaptureController(deviceSet: ds)
let shutdownLock = NSLock()

func initiateGracefulShutdown() {
    shutdownLock.lock()
    if gShuttingDown {
        shutdownLock.unlock()
        return
    }
    gShuttingDown = true
    shutdownLock.unlock()

    // Hard watchdog: never hang forever in kernel exit if CoreSimulator is stuck
    DispatchQueue.global(qos: .userInteractive).asyncAfter(deadline: .now() + 1.2) {
        _exit(0)
    }
    controller.stopNonBlocking()
    DispatchQueue.global(qos: .userInteractive).asyncAfter(deadline: .now() + 0.15) {
        exit(0)
    }
}

let sigSrc = DispatchSource.makeSignalSource(signal: SIGTERM, queue: .main)
sigSrc.setEventHandler { initiateGracefulShutdown() }
sigSrc.resume()
signal(SIGTERM, SIG_IGN)

let sigInt = DispatchSource.makeSignalSource(signal: SIGINT, queue: .main)
sigInt.setEventHandler { initiateGracefulShutdown() }
sigInt.resume()
signal(SIGINT, SIG_IGN)

controller.startPollingAndStdin()
RunLoop.main.run()
