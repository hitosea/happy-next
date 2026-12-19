import AppKit
import CoreGraphics
import CoreMedia
import CoreVideo
import Darwin
import Foundation
import HappyComputerMacOSCore
import IOKit.pwr_mgt
import ScreenCaptureKit
import VideoToolbox

/// Phase 2 realtime desktop/window capture for macOS.
///
/// Captures a display or single window with ScreenCaptureKit (a persistent `SCStream`) and
/// encodes frames with VideoToolbox as Annex-B H.264 written to stdout. Quality hot-switch
/// commands (`QUALITY maxSize=<int> fps=<int> bitrate=<int>`) arrive on stdin and only
/// reconfigure the encoder — the SCStream itself is never restarted.

struct StreamCliConfig: Sendable {
    enum TargetKind: String, Sendable {
        case display
        case window
    }

    var targetKind: TargetKind = .display
    var displayId: String?
    var windowId: String?
    var maxSize: Int = 1080
    var fps: Int = 30
    var bitrate: Int = 1_800_000
}

private func streamLog(_ message: String) {
    fputs(message + "\n", stderr)
    fflush(stderr)
}

private func streamFail(_ message: String, code: Int32 = 2) -> Never {
    streamLog("STREAM_ERROR \(message)")
    exit(code)
}

private func parseStreamCli(_ arguments: [String]) -> StreamCliConfig {
    var config = StreamCliConfig()
    var index = 0
    while index < arguments.count {
        let argument = arguments[index]
        switch argument {
        case "--stream":
            index += 1
        case "--target-kind":
            guard index + 1 < arguments.count else { streamFail("missing value for --target-kind") }
            guard let kind = StreamCliConfig.TargetKind(rawValue: arguments[index + 1]) else {
                streamFail("invalid --target-kind \(arguments[index + 1])")
            }
            config.targetKind = kind
            index += 2
        case "--display-id":
            guard index + 1 < arguments.count else { streamFail("missing value for --display-id") }
            config.displayId = arguments[index + 1]
            index += 2
        case "--window-id":
            guard index + 1 < arguments.count else { streamFail("missing value for --window-id") }
            config.windowId = arguments[index + 1]
            index += 2
        case "--max-size":
            guard index + 1 < arguments.count, let value = Int(arguments[index + 1]), value >= 0 else {
                streamFail("invalid value for --max-size")
            }
            config.maxSize = value
            index += 2
        case "--fps":
            guard index + 1 < arguments.count, let value = Int(arguments[index + 1]), value >= 1 else {
                streamFail("invalid value for --fps")
            }
            config.fps = min(120, value)
            index += 2
        case "--bitrate":
            guard index + 1 < arguments.count, let value = Int(arguments[index + 1]), value >= 100_000 else {
                streamFail("invalid value for --bitrate")
            }
            config.bitrate = value
            index += 2
        default:
            streamFail("unknown argument \(argument)")
        }
    }
    return config
}

private func computeStreamTargetEvenDimensions(srcWidth: Int, srcHeight: Int, maxSize: Int) -> (width: Int, height: Int) {
    let safeW = max(2, srcWidth)
    let safeH = max(2, srcHeight)
    if maxSize <= 0 || max(safeW, safeH) <= maxSize {
        return (width: max(2, (safeW / 2) * 2), height: max(2, (safeH / 2) * 2))
    }
    let safeMax = max(2, maxSize)
    let scale = min(Double(safeMax) / Double(safeW), Double(safeMax) / Double(safeH))
    let evenMax = max(2, (safeMax / 2) * 2)
    let dstW = max(2, min(evenMax, Int((Double(safeW) * scale / 2.0).rounded()) * 2))
    let dstH = max(2, min(evenMax, Int((Double(safeH) * scale / 2.0).rounded()) * 2))
    return (width: dstW, height: dstH)
}

private func writeAllToStdoutFD(_ data: Data) -> Bool {
    guard !data.isEmpty else { return true }
    return data.withUnsafeBytes { rawBuffer -> Bool in
        guard let base = rawBuffer.baseAddress else { return true }
        var offset = 0
        while offset < rawBuffer.count {
            let written = Darwin.write(STDOUT_FILENO, base.advanced(by: offset), rawBuffer.count - offset)
            if written > 0 {
                offset += written
            } else if written < 0 && errno == EINTR {
                continue
            } else {
                return false
            }
        }
        return true
    }
}

private func appendAvccNalUnits(
    from source: UnsafePointer<UInt8>,
    count: Int,
    nalHeaderLength: Int,
    into output: inout Data
) {
    let startCode: [UInt8] = [0x00, 0x00, 0x00, 0x01]
    guard nalHeaderLength == 4 || nalHeaderLength == 3 || nalHeaderLength == 2 || nalHeaderLength == 1 else {
        return
    }
    var offset = 0
    while offset + nalHeaderLength <= count {
        var nalLength = 0
        for byteIndex in 0..<nalHeaderLength {
            nalLength = (nalLength << 8) | Int(source[offset + byteIndex])
        }
        offset += nalHeaderLength
        guard nalLength > 0, offset + nalLength <= count else { return }
        output.append(contentsOf: startCode)
        output.append(source.advanced(by: offset), count: nalLength)
        offset += nalLength
    }
}

private let streamCompressionOutputCallback: VTCompressionOutputCallback = {
    outputCallbackRefCon,
    _,
    status,
    infoFlags,
    sampleBuffer in
    guard status == noErr,
          let sampleBuffer,
          CMSampleBufferDataIsReady(sampleBuffer),
          !infoFlags.contains(.frameDropped),
          let refcon = outputCallbackRefCon
    else {
        return
    }
    let capturer = Unmanaged<H264StreamCapturer>.fromOpaque(refcon).takeUnretainedValue()
    capturer.handleEncodedSampleBuffer(sampleBuffer)
}

final class H264StreamCapturer: @unchecked Sendable {
    private var maxSize: Int
    private var targetFps: Int
    private var targetBitrate: Int
    private var minFrameIntervalNs: UInt64
    private var needsEncoderReconfigure = false
    private var pendingKeyFrameRequest = false

    private let pointPixelScale: Double
    private let stdoutLock = NSLock()
    private let stateLock = NSLock()

    private var stopped = false
    private var lastAcceptedNs: UInt64 = 0
    private var encodedWidth = 0
    private var encodedHeight = 0
    private var forceNextKeyFrame = true
    private var compressionSession: VTCompressionSession?
    private var pixelTransferSession: VTPixelTransferSession?
    private var pixelBufferPool: CVPixelBufferPool?
    private var lastReadyWidth = 0
    private var lastReadyHeight = 0
    private var lastReadyScale = -1.0

    init(maxSize: Int, fps: Int, bitrate: Int, pointPixelScale: Double) {
        self.maxSize = maxSize <= 0 ? 0 : max(2, maxSize)
        self.targetFps = max(1, min(120, fps))
        self.targetBitrate = max(100_000, bitrate)
        self.minFrameIntervalNs = UInt64((1_000_000_000.0 / Double(self.targetFps)) * 0.85)
        self.pointPixelScale = max(0.1, pointPixelScale)
    }

    func updateQuality(maxSize: Int, fps: Int, bitrate: Int) {
        let nextMaxSize = maxSize <= 0 ? 0 : max(2, maxSize)
        let nextFps = max(1, min(120, fps))
        let nextBitrate = max(100_000, bitrate)
        let nextMinIntervalNs = UInt64((1_000_000_000.0 / Double(nextFps)) * 0.85)

        stateLock.lock()
        let changed = self.maxSize != nextMaxSize ||
            self.targetFps != nextFps ||
            self.targetBitrate != nextBitrate
        if changed {
            self.maxSize = nextMaxSize
            self.targetFps = nextFps
            self.targetBitrate = nextBitrate
            self.minFrameIntervalNs = nextMinIntervalNs
            self.needsEncoderReconfigure = true
        }
        stateLock.unlock()

        if changed {
            streamLog("STREAM_QUALITY_UPDATED maxSize=\(nextMaxSize) fps=\(nextFps) bitrate=\(nextBitrate)")
        }
    }

    func requestKeyFrame() {
        stateLock.lock()
        self.pendingKeyFrameRequest = true
        stateLock.unlock()
    }

    func stop() {
        stateLock.lock()
        if stopped {
            stateLock.unlock()
            return
        }
        stopped = true
        stateLock.unlock()
        teardownEncoderLocked()
        if let transfer = pixelTransferSession {
            VTPixelTransferSessionInvalidate(transfer)
            pixelTransferSession = nil
        }
    }

    private func isStopped() -> Bool {
        stateLock.lock()
        let value = stopped
        stateLock.unlock()
        return value
    }

    private func teardownEncoderLocked() {
        if let session = compressionSession {
            VTCompressionSessionCompleteFrames(session, untilPresentationTimeStamp: .invalid)
            VTCompressionSessionInvalidate(session)
            compressionSession = nil
        }
        pixelBufferPool = nil
        encodedWidth = 0
        encodedHeight = 0
    }

    private func ensureTransferSessionLocked() {
        if pixelTransferSession != nil { return }
        var transfer: VTPixelTransferSession?
        let status = VTPixelTransferSessionCreate(
            allocator: kCFAllocatorDefault,
            pixelTransferSessionOut: &transfer
        )
        if status == noErr, let transfer {
            VTSessionSetProperty(
                transfer,
                key: kVTPixelTransferPropertyKey_ScalingMode,
                value: kVTScalingMode_Normal
            )
            pixelTransferSession = transfer
        }
    }

    private func ensureEncoderLocked(
        width: Int,
        height: Int,
        sourceWidth: Int,
        fps: Int,
        bitrate: Int,
        forceReconfigure: Bool
    ) -> Bool {
        if !forceReconfigure,
           compressionSession != nil,
           encodedWidth == width,
           encodedHeight == height {
            return true
        }

        teardownEncoderLocked()

        var newSession: VTCompressionSession?
        let createStatus = VTCompressionSessionCreate(
            allocator: kCFAllocatorDefault,
            width: Int32(width),
            height: Int32(height),
            codecType: kCMVideoCodecType_H264,
            encoderSpecification: nil,
            imageBufferAttributes: nil,
            compressedDataAllocator: nil,
            outputCallback: streamCompressionOutputCallback,
            refcon: Unmanaged.passUnretained(self).toOpaque(),
            compressionSessionOut: &newSession
        )
        guard createStatus == noErr, let session = newSession else {
            streamLog("STREAM_ERROR VTCompressionSessionCreate failed status=\(createStatus) width=\(width) height=\(height)")
            return false
        }

        // Relax periodic IDR cadence to 10s so static desktops don't pulse an I-frame every second;
        // new viewers, reconnects, and quality switches still get an immediate IDR via forceNextKeyFrame / KEYFRAME.
        let maxKeyFrameInterval = max(1, min(fps * 10, 600))
        let bytesPerSecondLimit = max(16_384.0, (Double(bitrate) / 8.0) * 1.5)
        let dataRateLimits: [NSNumber] = [
            NSNumber(value: bytesPerSecondLimit),
            NSNumber(value: 1.0)
        ]

        VTSessionSetProperty(session, key: kVTCompressionPropertyKey_RealTime, value: kCFBooleanTrue)
        VTSessionSetProperty(session, key: kVTCompressionPropertyKey_ProfileLevel, value: kVTProfileLevel_H264_Baseline_AutoLevel)
        VTSessionSetProperty(session, key: kVTCompressionPropertyKey_AllowFrameReordering, value: kCFBooleanFalse)
        VTSessionSetProperty(session, key: kVTCompressionPropertyKey_ExpectedFrameRate, value: NSNumber(value: fps))
        VTSessionSetProperty(session, key: kVTCompressionPropertyKey_MaxKeyFrameInterval, value: NSNumber(value: maxKeyFrameInterval))
        VTSessionSetProperty(session, key: kVTCompressionPropertyKey_MaxKeyFrameIntervalDuration, value: NSNumber(value: 10.0))
        VTSessionSetProperty(session, key: kVTCompressionPropertyKey_AverageBitRate, value: NSNumber(value: bitrate))
        VTSessionSetProperty(session, key: kVTCompressionPropertyKey_DataRateLimits, value: dataRateLimits as CFArray)
        VTCompressionSessionPrepareToEncodeFrames(session)

        let poolAttrs: [CFString: Any] = [
            kCVPixelBufferPoolMinimumBufferCountKey: 4
        ]
        let pixelBufferAttrs: [CFString: Any] = [
            kCVPixelBufferPixelFormatTypeKey: Int(kCVPixelFormatType_32BGRA),
            kCVPixelBufferWidthKey: width,
            kCVPixelBufferHeightKey: height,
            kCVPixelBufferIOSurfacePropertiesKey: [:] as [CFString: Any]
        ]
        var pool: CVPixelBufferPool?
        let poolStatus = CVPixelBufferPoolCreate(
            kCFAllocatorDefault,
            poolAttrs as CFDictionary,
            pixelBufferAttrs as CFDictionary,
            &pool
        )
        if poolStatus == kCVReturnSuccess {
            self.pixelBufferPool = pool
        }

        self.compressionSession = session
        self.encodedWidth = width
        self.encodedHeight = height
        self.forceNextKeyFrame = true
        if isStopped() { return false }

        let logicalWidth = max(1.0, Double(sourceWidth) / pointPixelScale)
        let scale = Double(width) / logicalWidth
        if width != lastReadyWidth || height != lastReadyHeight || abs(scale - lastReadyScale) > 0.001 {
            lastReadyWidth = width
            lastReadyHeight = height
            lastReadyScale = scale
            let scaleText = String(format: "%.2f", scale)
            streamLog("STREAM_READY width=\(width) height=\(height) scale=\(scaleText)")
        }
        return true
    }

    func handleFrame(_ pixelBuffer: CVPixelBuffer, presentationTimeStamp: CMTime) {
        stateLock.lock()
        let currentStopped = stopped
        let currentMaxSize = maxSize
        let currentFps = targetFps
        let currentBitrate = targetBitrate
        let currentMinIntervalNs = minFrameIntervalNs
        let shouldReconfigure = needsEncoderReconfigure
        let shouldForceKeyFrame = pendingKeyFrameRequest
        if shouldForceKeyFrame {
            pendingKeyFrameRequest = false
        }
        stateLock.unlock()

        if currentStopped { return }

        let nowNs = DispatchTime.now().uptimeNanoseconds
        if !shouldReconfigure,
           !shouldForceKeyFrame,
           lastAcceptedNs > 0,
           nowNs > lastAcceptedNs,
           (nowNs - lastAcceptedNs) < currentMinIntervalNs {
            return
        }

        let srcW = CVPixelBufferGetWidth(pixelBuffer)
        let srcH = CVPixelBufferGetHeight(pixelBuffer)
        guard srcW > 0, srcH > 0 else { return }

        let target = computeStreamTargetEvenDimensions(srcWidth: srcW, srcHeight: srcH, maxSize: currentMaxSize)
        guard ensureEncoderLocked(
            width: target.width,
            height: target.height,
            sourceWidth: srcW,
            fps: currentFps,
            bitrate: currentBitrate,
            forceReconfigure: shouldReconfigure
        ),
              let session = compressionSession
        else {
            return
        }

        if shouldReconfigure {
            stateLock.lock()
            if self.maxSize == currentMaxSize &&
                self.targetFps == currentFps &&
                self.targetBitrate == currentBitrate {
                self.needsEncoderReconfigure = false
            }
            stateLock.unlock()
        }

        lastAcceptedNs = nowNs

        var bufferToEncode = pixelBuffer
        if srcW != target.width || srcH != target.height {
            ensureTransferSessionLocked()
            if let transfer = pixelTransferSession, let pool = pixelBufferPool {
                var scaledBuffer: CVPixelBuffer?
                if CVPixelBufferPoolCreatePixelBuffer(kCFAllocatorDefault, pool, &scaledBuffer) == kCVReturnSuccess,
                   let destination = scaledBuffer,
                   VTPixelTransferSessionTransferImage(transfer, from: pixelBuffer, to: destination) == noErr {
                    bufferToEncode = destination
                }
            }
        }

        var frameProperties: CFDictionary?
        if forceNextKeyFrame || shouldForceKeyFrame {
            forceNextKeyFrame = false
            frameProperties = [kVTEncodeFrameOptionKey_ForceKeyFrame: kCFBooleanTrue as Any] as CFDictionary
        }

        var flagsOut = VTEncodeInfoFlags()
        let encodeStatus = VTCompressionSessionEncodeFrame(
            session,
            imageBuffer: bufferToEncode,
            presentationTimeStamp: presentationTimeStamp,
            duration: .invalid,
            frameProperties: frameProperties,
            sourceFrameRefcon: nil,
            infoFlagsOut: &flagsOut
        )
        if encodeStatus != noErr {
            streamLog("STREAM_WARN VTCompressionSessionEncodeFrame status=\(encodeStatus)")
        }
    }

    func handleEncodedSampleBuffer(_ sampleBuffer: CMSampleBuffer) {
        if isStopped() { return }
        guard let formatDesc = CMSampleBufferGetFormatDescription(sampleBuffer),
              let dataBuffer = CMSampleBufferGetDataBuffer(sampleBuffer)
        else {
            return
        }

        var isKeyFrame = true
        if let attachments = CMSampleBufferGetSampleAttachmentsArray(sampleBuffer, createIfNecessary: false),
           CFArrayGetCount(attachments) > 0 {
            let rawDict = CFArrayGetValueAtIndex(attachments, 0)
            let dict = unsafeBitCast(rawDict, to: CFDictionary.self)
            let notSyncKey = Unmanaged.passUnretained(kCMSampleAttachmentKey_NotSync).toOpaque()
            if let notSyncPtr = CFDictionaryGetValue(dict, notSyncKey) {
                let notSyncBool = unsafeBitCast(notSyncPtr, to: CFBoolean.self)
                isKeyFrame = !CFBooleanGetValue(notSyncBool)
            }
        }

        var nalHeaderLength: Int32 = 4
        var paramSetCount: Int = 0
        let countStatus = CMVideoFormatDescriptionGetH264ParameterSetAtIndex(
            formatDesc,
            parameterSetIndex: 0,
            parameterSetPointerOut: nil,
            parameterSetSizeOut: nil,
            parameterSetCountOut: &paramSetCount,
            nalUnitHeaderLengthOut: &nalHeaderLength
        )

        var outData = Data()
        let startCode: [UInt8] = [0x00, 0x00, 0x00, 0x01]

        if isKeyFrame && countStatus == noErr && paramSetCount > 0 {
            for index in 0..<paramSetCount {
                var paramPtr: UnsafePointer<UInt8>?
                var paramSize = 0
                let psStatus = CMVideoFormatDescriptionGetH264ParameterSetAtIndex(
                    formatDesc,
                    parameterSetIndex: index,
                    parameterSetPointerOut: &paramPtr,
                    parameterSetSizeOut: &paramSize,
                    parameterSetCountOut: nil,
                    nalUnitHeaderLengthOut: nil
                )
                if psStatus == noErr, let ptr = paramPtr, paramSize > 0 {
                    outData.append(contentsOf: startCode)
                    outData.append(ptr, count: paramSize)
                }
            }
        }

        var lengthAtOffset = 0
        var totalLength = 0
        var dataPointer: UnsafeMutablePointer<Int8>?
        let blockStatus = CMBlockBufferGetDataPointer(
            dataBuffer,
            atOffset: 0,
            lengthAtOffsetOut: &lengthAtOffset,
            totalLengthOut: &totalLength,
            dataPointerOut: &dataPointer
        )
        guard totalLength > 0 else { return }

        if blockStatus == kCMBlockBufferNoErr, lengthAtOffset >= totalLength, let ptr = dataPointer {
            let u8Ptr = UnsafeRawPointer(ptr).assumingMemoryBound(to: UInt8.self)
            appendAvccNalUnits(from: u8Ptr, count: totalLength, nalHeaderLength: Int(nalHeaderLength), into: &outData)
        } else {
            var copied = [UInt8](repeating: 0, count: totalLength)
            let copyStatus = CMBlockBufferCopyDataBytes(
                dataBuffer,
                atOffset: 0,
                dataLength: totalLength,
                destination: &copied
            )
            guard copyStatus == kCMBlockBufferNoErr else { return }
            copied.withUnsafeBufferPointer { buffer in
                if let base = buffer.baseAddress {
                    appendAvccNalUnits(from: base, count: totalLength, nalHeaderLength: Int(nalHeaderLength), into: &outData)
                }
            }
        }

        guard !outData.isEmpty else { return }
        stdoutLock.lock()
        let ok = writeAllToStdoutFD(outData)
        stdoutLock.unlock()
        if !ok {
            stop()
            DispatchQueue.main.async { exit(0) }
        }
    }
}

enum DisplayPowerManager {
    private static let lock = NSLock()
    private nonisolated(unsafe) static var lastWakeTime: TimeInterval = 0

    /// Declares local user activity to wake a sleeping display (equivalent to `caffeinate -u`).
    static func wakeDisplay(reason: String = "Happy Next remote desktop") {
        var assertionId: IOPMAssertionID = 0
        let result = IOPMAssertionDeclareUserActivity(
            reason as CFString,
            kIOPMUserActiveLocal,
            &assertionId
        )
        if result == kIOReturnSuccess && assertionId != 0 {
            IOPMAssertionRelease(assertionId)
        }
        lock.lock()
        lastWakeTime = ProcessInfo.processInfo.systemUptime
        lock.unlock()
    }

    /// Throttled wake helper for repeated CLI computer-use actions.
    static func wakeDisplayIfNeeded(minIntervalSeconds: TimeInterval = 10, reason: String = "Happy Next computer-use") {
        let now = ProcessInfo.processInfo.systemUptime
        lock.lock()
        let shouldWake = (now - lastWakeTime) >= minIntervalSeconds
        lock.unlock()
        if shouldWake {
            wakeDisplay(reason: reason)
        }
    }
}

final class DisplaySleepAssertion: @unchecked Sendable {
    private let lock = NSLock()
    private var assertionId: IOPMAssertionID = 0

    init(reason: String = "Happy Next remote desktop streaming") {
        var id: IOPMAssertionID = 0
        let result = IOPMAssertionCreateWithName(
            kIOPMAssertionTypePreventUserIdleDisplaySleep as CFString,
            IOPMAssertionLevel(kIOPMAssertionLevelOn),
            reason as CFString,
            &id
        )
        if result == kIOReturnSuccess {
            self.assertionId = id
        }
    }

    func release() {
        lock.lock()
        let id = assertionId
        assertionId = 0
        lock.unlock()
        if id != 0 {
            IOPMAssertionRelease(id)
        }
    }

    deinit {
        release()
    }
}

final class StreamPipeline: NSObject, SCStreamOutput, SCStreamDelegate, @unchecked Sendable {
    let capturer: H264StreamCapturer
    private let sleepAssertion: DisplaySleepAssertion
    private var stream: SCStream!
    private let sampleQueue = DispatchQueue(label: "com.happy.computer.stream.samples", qos: .userInteractive)

    init(
        filter: SCContentFilter,
        configuration: SCStreamConfiguration,
        capturer: H264StreamCapturer,
        sleepAssertion: DisplaySleepAssertion
    ) {
        self.capturer = capturer
        self.sleepAssertion = sleepAssertion
        super.init()
        self.stream = SCStream(filter: filter, configuration: configuration, delegate: self)
    }

    static func start(config: StreamCliConfig) async throws -> StreamPipeline {
        // Wake a sleeping display before querying ScreenCaptureKit.
        DisplayPowerManager.wakeDisplay(reason: "Happy Next remote desktop streaming")

        if SessionLockProbe.isLocked() {
            throw NSError(
                domain: "HappyComputerStream",
                code: 10,
                userInfo: [NSLocalizedDescriptionKey: SessionLockProbe.lockedMessage]
            )
        }

        // Hold a display-sleep assertion while streaming so the screen doesn't turn off mid-session.
        let sleepAssertion = DisplaySleepAssertion()
        do {
            var content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)
            if config.targetKind == .display && content.displays.isEmpty {
                // Give WindowServer a brief window to bring displays online after waking from sleep.
                for _ in 0..<3 {
                    try? await Task.sleep(nanoseconds: 300_000_000)
                    if SessionLockProbe.isLocked() {
                        throw NSError(
                            domain: "HappyComputerStream",
                            code: 10,
                            userInfo: [NSLocalizedDescriptionKey: SessionLockProbe.lockedMessage]
                        )
                    }
                    content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)
                    if !content.displays.isEmpty {
                        break
                    }
                }
            }

            let filter: SCContentFilter
            let sourcePixelWidth: Int
            let sourcePixelHeight: Int
            let pointPixelScale: Double

            switch config.targetKind {
            case .display:
                let displays = content.displays
                guard !displays.isEmpty else {
                    if SessionLockProbe.isLocked() {
                        throw NSError(
                            domain: "HappyComputerStream",
                            code: 10,
                            userInfo: [NSLocalizedDescriptionKey: SessionLockProbe.lockedMessage]
                        )
                    }
                    throw NSError(
                        domain: "HappyComputerStream",
                        code: 1,
                        userInfo: [NSLocalizedDescriptionKey: "no capturable display found (screen may be asleep, locked, or no monitor/virtual display is attached)"]
                    )
                }
                let selected: SCDisplay
                if let requested = config.displayId, !requested.isEmpty, requested.lowercased() != "primary" {
                    if let numeric = UInt32(requested), let match = displays.first(where: { $0.displayID == numeric }) {
                        selected = match
                    } else if let index = Int(requested), displays.indices.contains(index) {
                        selected = displays[index]
                    } else {
                        throw NSError(domain: "HappyComputerStream", code: 2, userInfo: [NSLocalizedDescriptionKey: "display \(requested) not found"])
                    }
                } else if let primary = displays.first(where: { $0.displayID == CGMainDisplayID() }) {
                    selected = primary
                } else {
                    selected = displays[0]
                }
                filter = SCContentFilter(display: selected, excludingWindows: [])
                let bounds = CGDisplayBounds(selected.displayID)
                let screenScale = NSScreen.screens.first { screen in
                    (screen.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? NSNumber)?.uint32Value == selected.displayID
                }.map { Double($0.backingScaleFactor) }
                let scale = screenScale ?? max(1.0, Double(CGDisplayPixelsWide(selected.displayID)) / max(1.0, Double(bounds.width)))
                pointPixelScale = scale
                sourcePixelWidth = max(2, Int((max(Double(bounds.width), 1.0) * scale).rounded()))
                sourcePixelHeight = max(2, Int((max(Double(bounds.height), 1.0) * scale).rounded()))

            case .window:
                let windows = content.windows.filter { $0.frame.width >= 1 && $0.frame.height >= 1 }
                let selected: SCWindow
                if let requested = config.windowId, !requested.isEmpty {
                    guard let numeric = UInt32(requested), let match = windows.first(where: { $0.windowID == CGWindowID(numeric) }) else {
                        throw NSError(domain: "HappyComputerStream", code: 3, userInfo: [NSLocalizedDescriptionKey: "window \(requested) not found"])
                    }
                    selected = match
                } else if let fallback = windows.filter({ $0.isOnScreen }).sorted(by: {
                    ($0.frame.width * $0.frame.height) > ($1.frame.width * $1.frame.height)
                }).first {
                    selected = fallback
                } else {
                    throw NSError(domain: "HappyComputerStream", code: 4, userInfo: [NSLocalizedDescriptionKey: "no capturable window found"])
                }
                filter = SCContentFilter(desktopIndependentWindow: selected)
                let frame = selected.frame
                let matchedScale = NSScreen.screens.first { $0.frame.intersects(frame) }.map { Double($0.backingScaleFactor) }
                let mainScale = NSScreen.main.map { Double($0.backingScaleFactor) }
                let screenScale = matchedScale ?? mainScale ?? 2.0
                pointPixelScale = max(1.0, screenScale)
                sourcePixelWidth = max(2, Int((max(Double(frame.width), 1.0) * pointPixelScale).rounded()))
                sourcePixelHeight = max(2, Int((max(Double(frame.height), 1.0) * pointPixelScale).rounded()))
            }

            let streamConfig = SCStreamConfiguration()
            streamConfig.width = sourcePixelWidth
            streamConfig.height = sourcePixelHeight
            streamConfig.minimumFrameInterval = CMTime(value: 1, timescale: 60)
            streamConfig.queueDepth = 5
            streamConfig.showsCursor = false
            streamConfig.pixelFormat = kCVPixelFormatType_32BGRA
            streamConfig.scalesToFit = true
            if #available(macOS 14.0, *) {
                streamConfig.preservesAspectRatio = true
            }
            streamConfig.capturesAudio = false

            let capturer = H264StreamCapturer(
                maxSize: config.maxSize,
                fps: config.fps,
                bitrate: config.bitrate,
                pointPixelScale: pointPixelScale
            )
            let pipeline = StreamPipeline(
                filter: filter,
                configuration: streamConfig,
                capturer: capturer,
                sleepAssertion: sleepAssertion
            )
            try pipeline.stream.addStreamOutput(pipeline, type: .screen, sampleHandlerQueue: pipeline.sampleQueue)
            try await pipeline.stream.startCapture()
            return pipeline
        } catch {
            sleepAssertion.release()
            throw error
        }
    }

    func stream(_ stream: SCStream, didOutputSampleBuffer sampleBuffer: CMSampleBuffer, of outputType: SCStreamOutputType) {
        guard outputType == .screen, CMSampleBufferDataIsReady(sampleBuffer) else { return }
        if let attachments = CMSampleBufferGetSampleAttachmentsArray(sampleBuffer, createIfNecessary: false) as? [[SCStreamFrameInfo: Any]],
           let statusRaw = attachments.first?[.status] as? Int,
           let status = SCFrameStatus(rawValue: statusRaw),
           status != .complete {
            return
        }
        guard let pixelBuffer = CMSampleBufferGetImageBuffer(sampleBuffer) else { return }
        capturer.handleFrame(pixelBuffer, presentationTimeStamp: CMSampleBufferGetPresentationTimeStamp(sampleBuffer))
    }

    func stream(_ stream: SCStream, didStopWithError error: Error) {
        capturer.stop()
        sleepAssertion.release()
        streamLog("STREAM_ERROR capture stopped: \(error.localizedDescription)")
        DispatchQueue.main.async { exit(1) }
    }
}

private func handleStreamQualityLine(_ line: String, capturer: H264StreamCapturer) {
    let trimmed = line.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { return }
    let tokens = trimmed.split(whereSeparator: { $0 == " " || $0 == "\t" })
    guard let firstToken = tokens.first else { return }
    if String(firstToken) == "KEYFRAME" {
        capturer.requestKeyFrame()
        return
    }
    guard String(firstToken) == "QUALITY" else { return }
    var parsedMaxSize: Int?
    var parsedFps: Int?
    var parsedBitrate: Int?
    for token in tokens.dropFirst() {
        let parts = token.split(separator: "=", maxSplits: 1)
        guard parts.count == 2, let value = Int(parts[1]) else { continue }
        switch String(parts[0]) {
        case "maxSize":
            parsedMaxSize = value
        case "fps":
            parsedFps = value
        case "bitrate":
            parsedBitrate = value
        default:
            break
        }
    }
    if let maxSize = parsedMaxSize,
       let fps = parsedFps,
       let bitrate = parsedBitrate,
       maxSize >= 0,
       fps >= 1,
       bitrate >= 100_000 {
        capturer.updateQuality(maxSize: maxSize, fps: fps, bitrate: bitrate)
    } else {
        streamLog("STREAM_WARN invalid QUALITY command: \(trimmed)")
    }
}

private func startStreamStdinLoop(capturer: H264StreamCapturer) {
    DispatchQueue.global(qos: .utility).async {
        var readBuffer = [UInt8](repeating: 0, count: 1024)
        var pending = Data()
        while true {
            let bytesRead = Darwin.read(STDIN_FILENO, &readBuffer, readBuffer.count)
            if bytesRead > 0 {
                pending.append(contentsOf: readBuffer[0..<bytesRead])
                while let newlineIndex = pending.firstIndex(of: 0x0A) {
                    let lineData = pending.subdata(in: pending.startIndex..<newlineIndex)
                    pending.removeSubrange(pending.startIndex...newlineIndex)
                    if let line = String(data: lineData, encoding: .utf8) {
                        handleStreamQualityLine(line, capturer: capturer)
                    }
                }
                if pending.count > 4096 {
                    pending.removeAll(keepingCapacity: true)
                }
            } else if bytesRead == 0 {
                if !pending.isEmpty, let line = String(data: pending, encoding: .utf8) {
                    handleStreamQualityLine(line, capturer: capturer)
                    pending.removeAll()
                }
                break
            } else {
                if errno == EINTR { continue }
                break
            }
        }
    }
}

private struct StreamStartupError: Error {
    let message: String
}

private final class StreamStartupGate: @unchecked Sendable {
    let semaphore = DispatchSemaphore(value: 0)
    var result: Result<StreamPipeline, StreamStartupError>?
}

private final class StreamRetainer: @unchecked Sendable {
    static let shared = StreamRetainer()
    private let lock = NSLock()
    private var pipeline: StreamPipeline?

    func retain(_ pipeline: StreamPipeline) {
        lock.lock()
        self.pipeline = pipeline
        lock.unlock()
    }
}

func runStreamMode(arguments: [String]) {
    signal(SIGPIPE, SIG_IGN)
    let config = parseStreamCli(arguments)
    // Wake a sleeping display first, then check screen lock before preflighting TCC
    // (macOS can report Screen Recording as untrusted/denied while the session is locked).
    DisplayPowerManager.wakeDisplay(reason: "Happy Next remote desktop streaming")
    if SessionLockProbe.isLocked() {
        streamFail(SessionLockProbe.lockedMessage, code: 1)
    }
    guard CGPreflightScreenCaptureAccess() else {
        streamFail("screen recording permission is not granted to Happy Next Computer Use", code: 77)
    }
    // Why: ScreenCaptureKit needs a WindowServer connection and a serviced main queue; in a bare
    // CLI process blocking main on a semaphore makes SCShareableContent drop its continuation.
    MainActor.assumeIsolated {
        _ = NSApplication.shared
    }
    _ = CGMainDisplayID()
    let gate = StreamStartupGate()
    Task.detached {
        do {
            let pipeline = try await StreamPipeline.start(config: config)
            gate.result = .success(pipeline)
            StreamRetainer.shared.retain(pipeline)
            startStreamStdinLoop(capturer: pipeline.capturer)
        } catch {
            streamFail("failed to start capture: \(error.localizedDescription)", code: 1)
        }
    }
    DispatchQueue.main.asyncAfter(deadline: .now() + 20) {
        if gate.result == nil {
            streamFail("capture startup timed out (ScreenCaptureKit did not respond)", code: 1)
        }
    }
    dispatchMain()
}
