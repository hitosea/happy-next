/**
 * macOS CoreMediaIO + AVFoundation + VideoToolbox native 60fps USB H.264 capture
 * for physical iOS devices.
 *
 * Embeds a zero-dependency Swift CLI helper compiled on-demand with `swiftc -O`
 * and content-addressed via SHA-256 under `~/.happy-next/wda/bin/`.
 * Safe to import on any OS (non-macOS hosts gracefully report unavailable).
 */

import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
    existsSync as fsExistsSync,
    mkdirSync as fsMkdirSync,
    readFileSync as fsReadFileSync,
    writeFileSync as fsWriteFileSync,
} from 'node:fs'
import { homedir as osHomedir, platform as osPlatform } from 'node:os'
import { dirname, join } from 'node:path'
import { IosEmulatorError } from '../errors'
import {
    AnnexBH264StreamAssembler,
    computeScaledEvenDimensions,
    type AnnexBH264Packet,
} from '../ffmpeg-transcoder'
import { defaultProcessRunner } from '../process-runner'
import {
    DEFAULT_IOS_STREAM_QUALITY,
    getIosStreamQualityConfig,
    type IosStreamQualityConfig,
    type IosStreamQualityPreset,
    type ProcessRunner,
} from '../types'
import type { IosPhysicalScreenSize } from './types'

export type FfmpegH264Frame = AnnexBH264Packet

export interface CmioCaptureDevice {
    uniqueID: string
    name: string
    modelID: string
    hasMuxed: boolean
    hasVideo: boolean
}

export interface CmioDeviceMatchTarget {
    udid: string
    coreDeviceId?: string
    name?: string
}

export interface CmioCaptureAvailability {
    available: boolean
    reason?: string
    binaryCached: boolean
    binaryPath?: string
    swiftcAvailable: boolean
    swiftcPath?: string
}

export interface EnsureCmioCaptureBinaryOptions {
    platform?: NodeJS.Platform
    homeDir?: string
    binDir?: string
    binaryPath?: string
    swiftcPath?: string
    source?: string
    env?: NodeJS.ProcessEnv
    runner?: ProcessRunner
    compileTimeoutMs?: number
    existsSync?: (path: string) => boolean
    readFileSync?: (path: string, encoding: BufferEncoding) => string
    writeFileSync?: (path: string, data: string, encoding: BufferEncoding) => void
    mkdirSync?: (path: string, options?: { recursive?: boolean }) => void
}

export interface ListCmioIosDevicesOptions extends EnsureCmioCaptureBinaryOptions {
    timeoutMs?: number
}

export interface ProbeCmioCaptureOptions {
    platform?: NodeJS.Platform
    homeDir?: string
    binDir?: string
    binaryPath?: string
    swiftcPath?: string
    source?: string
    env?: NodeJS.ProcessEnv
    runner?: ProcessRunner
    existsSync?: (path: string) => boolean
    readFileSync?: (path: string, encoding: BufferEncoding) => string
}

export interface IosCmioH264StreamCallbacks {
    onMeta: (meta: IosPhysicalScreenSize) => void
    onFrame: (frame: FfmpegH264Frame) => void
    onUnavailable: (reason: string) => void
    onError: (message: string) => void
}

export interface IosCmioH264StreamOptions extends EnsureCmioCaptureBinaryOptions {
    quality?: IosStreamQualityPreset
    spawnFn?: (command: string, args: readonly string[], options: SpawnOptions) => ChildProcess
    ensureBinary?: () => Promise<string>
    listDevices?: (binaryPath: string) => Promise<CmioCaptureDevice[]>
    listTimeoutMs?: number
    idleFlushMs?: number
    firstFrameTimeoutMs?: number
}

export const CMIO_HELPER_BINARY_NAME = 'happy-ios-cmio-capture'

const CMIO_REQUIRES_MACOS =
    'CoreMediaIO USB capture requires macOS with Xcode Command Line Tools (`swiftc`).'
const DEFAULT_COMPILE_TIMEOUT_MS = 120_000
const DEFAULT_LIST_TIMEOUT_MS = 8_000
const DEFAULT_PROBE_TIMEOUT_MS = 3_000
const DEFAULT_IDLE_FLUSH_MS = 15
const DEFAULT_FIRST_FRAME_TIMEOUT_MS = 8_000
const SIGKILL_FALLBACK_MS = 1_500
const RESTART_EXIT_WAIT_TIMEOUT_MS = 2_000
const MAX_CAPTURED_STDERR_BYTES = 4_096

const CMIO_READY_RE = /\bCMIO_READY\s+width=(\d+)\s+height=(\d+)\b/

/**
 * Embedded macOS Swift CLI helper for CoreMediaIO + AVFoundation + VideoToolbox
 * real-time USB iOS screen capture -> Annex-B H.264 on stdout.
 *
 * Compiled with `-O -swift-version 5` so Apple Swift 5 and Swift 6+ toolchains
 * compile cleanly without strict concurrency false positives.
 */
export const CMIO_HELPER_SWIFT_SOURCE = String.raw`import AVFoundation
import CoreMedia
import CoreMediaIO
import CoreVideo
import Foundation
import VideoToolbox

struct CmioDeviceInfo: Encodable {
    let uniqueID: String
    let name: String
    let modelID: String
    let hasMuxed: Bool
    let hasVideo: Bool
}

struct CliConfig {
    var listMode: Bool = false
    var deviceId: String?
    var deviceName: String?
    var maxSize: Int = 1080
    var fps: Int = 30
    var bitrate: Int = 1_800_000
}

func logStderr(_ message: String) {
    fputs(message + "\n", stderr)
    fflush(stderr)
}

func failAndExit(_ message: String, code: Int32 = 1) -> Never {
    logStderr("CMIO_ERROR \(message)")
    exit(code)
}

func enableScreenCaptureDevices() {
    var property = CMIOObjectPropertyAddress(
        mSelector: CMIOObjectPropertySelector(kCMIOHardwarePropertyAllowScreenCaptureDevices),
        mScope: CMIOObjectPropertyScope(kCMIOObjectPropertyScopeGlobal),
        mElement: CMIOObjectPropertyElement(0)
    )
    var allow: UInt32 = 1
    let dataSize = UInt32(MemoryLayout<UInt32>.size)
    let status = CMIOObjectSetPropertyData(
        CMIOObjectID(kCMIOObjectSystemObject),
        &property,
        0,
        nil,
        dataSize,
        &allow
    )
    if status != noErr {
        logStderr("CMIO_WARN enableScreenCaptureDevices status=\(status)")
    }
}

func discoveryDeviceTypes() -> [AVCaptureDevice.DeviceType] {
    if #available(macOS 14.0, *) {
        return [.external, .builtInWideAngleCamera, .continuityCamera]
    } else {
        return [.externalUnknown, .builtInWideAngleCamera]
    }
}

func isIosCandidateDevice(_ device: AVCaptureDevice) -> Bool {
    let modelLower = device.modelID.lowercased()
    if modelLower.contains("ios") || modelLower.contains("iphone") || modelLower.contains("ipad") {
        return true
    }
    return device.hasMediaType(.muxed)
}

func discoverIosCaptureDevices() -> [AVCaptureDevice] {
    let session = AVCaptureDevice.DiscoverySession(
        deviceTypes: discoveryDeviceTypes(),
        mediaType: nil,
        position: .unspecified
    )
    return session.devices.filter { isIosCandidateDevice($0) }
}

func normalizeId(_ value: String) -> String {
    return value
        .trimmingCharacters(in: .whitespacesAndNewlines)
        .replacingOccurrences(of: "-", with: "")
        .lowercased()
}

func normalizeName(_ value: String) -> String {
    return value.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
}

func matchCaptureDevice(
    devices: [AVCaptureDevice],
    targetId: String?,
    targetName: String?,
    allowSingleFallback: Bool
) -> AVCaptureDevice? {
    if let rawId = targetId {
        let needle = normalizeId(rawId)
        if !needle.isEmpty {
            if let exact = devices.first(where: { normalizeId($0.uniqueID) == needle }) {
                return exact
            }
        }
    }

    if let rawName = targetName {
        let needle = normalizeName(rawName)
        if !needle.isEmpty {
            let matches = devices.filter { normalizeName($0.localizedName) == needle }
            if matches.count == 1 {
                return matches[0]
            }
        }
    }

    let hasTargetName = !(targetName?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ?? true)
    if allowSingleFallback && !hasTargetName {
        let iosDevices = devices.filter {
            $0.modelID.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == "ios device"
        }
        if iosDevices.count == 1 {
            return iosDevices[0]
        }
    }

    return nil
}

func waitAndDiscoverDevices(maxWaitSeconds: TimeInterval, earlyStopAfter: TimeInterval) -> [AVCaptureDevice] {
    let start = Date()
    var latest = discoverIosCaptureDevices()
    while true {
        let elapsed = Date().timeIntervalSince(start)
        if elapsed >= maxWaitSeconds {
            break
        }
        if !latest.isEmpty && elapsed >= earlyStopAfter {
            break
        }
        RunLoop.current.run(until: Date(timeIntervalSinceNow: 0.1))
        latest = discoverIosCaptureDevices()
    }
    return latest
}

func waitForMatchingDevice(targetId: String?, targetName: String?, maxWaitSeconds: TimeInterval) -> AVCaptureDevice? {
    let start = Date()
    let fallbackThreshold: TimeInterval = min(1.2, maxWaitSeconds)
    while true {
        let devices = discoverIosCaptureDevices()
        if let exact = matchCaptureDevice(
            devices: devices,
            targetId: targetId,
            targetName: targetName,
            allowSingleFallback: false
        ) {
            return exact
        }
        let elapsed = Date().timeIntervalSince(start)
        if elapsed >= fallbackThreshold {
            if let fallback = matchCaptureDevice(
                devices: devices,
                targetId: targetId,
                targetName: targetName,
                allowSingleFallback: true
            ) {
                return fallback
            }
        }
        if elapsed >= maxWaitSeconds {
            return nil
        }
        RunLoop.current.run(until: Date(timeIntervalSinceNow: 0.1))
    }
}

func computeTargetEvenDimensions(srcWidth: Int, srcHeight: Int, maxSize: Int) -> (width: Int, height: Int) {
    let safeW = max(2, srcWidth)
    let safeH = max(2, srcHeight)
    if maxSize <= 0 {
        return (
            width: max(2, (safeW / 2) * 2),
            height: max(2, (safeH / 2) * 2)
        )
    }
    let safeMax = max(2, maxSize)
    if max(safeW, safeH) <= safeMax {
        return (
            width: max(2, (safeW / 2) * 2),
            height: max(2, (safeH / 2) * 2)
        )
    }
    let scale = min(Double(safeMax) / Double(safeW), Double(safeMax) / Double(safeH))
    let evenMax = max(2, (safeMax / 2) * 2)
    let dstW = max(2, min(evenMax, Int((Double(safeW) * scale / 2.0).rounded()) * 2))
    let dstH = max(2, min(evenMax, Int((Double(safeH) * scale / 2.0).rounded()) * 2))
    return (width: dstW, height: dstH)
}

func writeAllToStdout(_ data: Data) -> Bool {
    if data.isEmpty {
        return true
    }
    if #available(macOS 10.15.4, *) {
        do {
            try FileHandle.standardOutput.write(contentsOf: data)
            return true
        } catch {
            return false
        }
    } else {
        return data.withUnsafeBytes { rawBuffer -> Bool in
            guard let base = rawBuffer.baseAddress else { return true }
            var totalWritten = 0
            while totalWritten < rawBuffer.count {
                let n = Darwin.write(STDOUT_FILENO, base.advanced(by: totalWritten), rawBuffer.count - totalWritten)
                if n > 0 {
                    totalWritten += n
                } else if n < 0 && errno == EINTR {
                    continue
                } else {
                    return false
                }
            }
            return true
        }
    }
}

func appendAvccNalUnits(
    from pointer: UnsafePointer<UInt8>,
    count totalLength: Int,
    nalHeaderLength: Int,
    into outData: inout Data
) {
    let startCode: [UInt8] = [0x00, 0x00, 0x00, 0x01]
    let headerLen = max(1, min(4, nalHeaderLength))
    var offset = 0
    while offset + headerLen <= totalLength {
        var nalLength = 0
        for i in 0..<headerLen {
            nalLength = (nalLength << 8) | Int(pointer[offset + i])
        }
        offset += headerLen
        if nalLength <= 0 || offset + nalLength > totalLength {
            break
        }
        outData.append(contentsOf: startCode)
        outData.append(pointer.advanced(by: offset), count: nalLength)
        offset += nalLength
    }
}

private let vtCompressionOutputCallback: VTCompressionOutputCallback = {
    outputCallbackRefCon,
    _,
    status,
    infoFlags,
    sampleBuffer in
    guard status == noErr,
          let sampleBuffer = sampleBuffer,
          CMSampleBufferDataIsReady(sampleBuffer),
          !infoFlags.contains(.frameDropped),
          let refcon = outputCallbackRefCon
    else {
        return
    }
    let capturer = Unmanaged<CmioH264Capturer>.fromOpaque(refcon).takeUnretainedValue()
    capturer.handleEncodedSampleBuffer(sampleBuffer)
}

final class CmioH264Capturer: NSObject, AVCaptureVideoDataOutputSampleBufferDelegate {
    private let device: AVCaptureDevice
    private var maxSize: Int
    private var targetFps: Int
    private var targetBitrate: Int
    private var minFrameIntervalNs: UInt64
    private var needsEncoderReconfigure: Bool = false

    private let captureSession = AVCaptureSession()
    private let captureQueue = DispatchQueue(label: "com.happy.cmio.capture", qos: .userInteractive)
    private let stdoutLock = NSLock()
    private let stateLock = NSLock()

    private var stopped = false
    private var lastAcceptedNs: UInt64 = 0
    private var encodedWidth: Int = 0
    private var encodedHeight: Int = 0
    private var forceNextKeyFrame: Bool = true
    private var compressionSession: VTCompressionSession?
    private var pixelTransferSession: VTPixelTransferSession?
    private var pixelBufferPool: CVPixelBufferPool?
    private var runtimeErrorObserver: NSObjectProtocol?

    init(device: AVCaptureDevice, maxSize: Int, fps: Int, bitrate: Int) {
        self.device = device
        self.maxSize = maxSize <= 0 ? 0 : max(2, maxSize)
        self.targetFps = max(1, min(120, fps))
        self.targetBitrate = max(100_000, bitrate)
        // 85% jitter tolerance preserves full 60fps cadence on 60Hz USB streams
        // while reliably throttling 60Hz -> 30fps or 24fps.
        self.minFrameIntervalNs = UInt64((1_000_000_000.0 / Double(self.targetFps)) * 0.85)
        super.init()
    }

    func updateQuality(maxSize: Int, fps: Int, bitrate: Int) {
        let nextMaxSize = maxSize <= 0 ? 0 : max(2, maxSize)
        let nextFps = max(1, min(120, fps))
        let nextBitrate = max(100_000, bitrate)
        let nextMinIntervalNs = UInt64((1_000_000_000.0 / Double(nextFps)) * 0.85)

        stateLock.lock()
        let changed =
            self.maxSize != nextMaxSize ||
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
            logStderr("CMIO_QUALITY_UPDATED maxSize=\(nextMaxSize) fps=\(nextFps) bitrate=\(nextBitrate)")
        }
    }

    func start() throws {
        var transfer: VTPixelTransferSession?
        let transferStatus = VTPixelTransferSessionCreate(
            allocator: kCFAllocatorDefault,
            pixelTransferSessionOut: &transfer
        )
        if transferStatus == noErr, let ts = transfer {
            VTSessionSetProperty(
                ts,
                key: kVTPixelTransferPropertyKey_ScalingMode,
                value: kVTScalingMode_Normal
            )
            self.pixelTransferSession = ts
        }

        captureSession.beginConfiguration()
        let input = try AVCaptureDeviceInput(device: device)
        guard captureSession.canAddInput(input) else {
            captureSession.commitConfiguration()
            throw NSError(
                domain: "CmioH264Capturer",
                code: 1,
                userInfo: [NSLocalizedDescriptionKey: "Cannot add AVCaptureDeviceInput for device \(device.uniqueID)"]
            )
        }
        captureSession.addInput(input)

        // NV12 (FourCC 420v, 420YpCbCr8BiPlanarVideoRange) so Swift 5/6 SDKs compile cleanly.
        let nv12VideoRangePixelFormat: OSType = 0x34323076

        let output = AVCaptureVideoDataOutput()
        output.alwaysDiscardsLateVideoFrames = true
        output.videoSettings = [
            kCVPixelBufferPixelFormatTypeKey as String: Int(nv12VideoRangePixelFormat)
        ]
        output.setSampleBufferDelegate(self, queue: captureQueue)
        guard captureSession.canAddOutput(output) else {
            captureSession.commitConfiguration()
            throw NSError(
                domain: "CmioH264Capturer",
                code: 2,
                userInfo: [NSLocalizedDescriptionKey: "Cannot add AVCaptureVideoDataOutput for device \(device.uniqueID)"]
            )
        }
        captureSession.addOutput(output)
        captureSession.commitConfiguration()

        runtimeErrorObserver = NotificationCenter.default.addObserver(
            forName: AVCaptureSession.runtimeErrorNotification,
            object: captureSession,
            queue: nil
        ) { [weak self] notification in
            let err = notification.userInfo?[AVCaptureSessionErrorKey] as? NSError
            logStderr("CMIO_ERROR AVCaptureSession runtime error: \(err?.localizedDescription ?? "unknown")")
            self?.requestShutdown(exitCode: 2)
        }

        captureSession.startRunning()
        if !captureSession.isRunning {
            throw NSError(
                domain: "CmioH264Capturer",
                code: 3,
                userInfo: [NSLocalizedDescriptionKey: "AVCaptureSession failed to start running for device \(device.uniqueID)"]
            )
        }
    }

    func stop() {
        stateLock.lock()
        if stopped {
            stateLock.unlock()
            return
        }
        stopped = true
        stateLock.unlock()

        if let observer = runtimeErrorObserver {
            NotificationCenter.default.removeObserver(observer)
            runtimeErrorObserver = nil
        }

        if captureSession.isRunning {
            captureSession.stopRunning()
        }

        captureQueue.sync {
            self.teardownEncoderLocked()
            if let ts = self.pixelTransferSession {
                VTPixelTransferSessionInvalidate(ts)
                self.pixelTransferSession = nil
            }
        }
    }

    func requestShutdown(exitCode: Int32 = 0) {
        DispatchQueue.main.async {
            self.stop()
            exit(exitCode)
        }
    }

    private func isStopped() -> Bool {
        stateLock.lock()
        let val = stopped
        stateLock.unlock()
        return val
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

    private func ensureEncoderLocked(
        width: Int,
        height: Int,
        fps: Int,
        bitrate: Int,
        forceReconfigure: Bool
    ) -> Bool {
        if !forceReconfigure && compressionSession != nil && encodedWidth == width && encodedHeight == height {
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
            outputCallback: vtCompressionOutputCallback,
            refcon: Unmanaged.passUnretained(self).toOpaque(),
            compressionSessionOut: &newSession
        )
        guard createStatus == noErr, let session = newSession else {
            logStderr("CMIO_ERROR VTCompressionSessionCreate failed status=\(createStatus) width=\(width) height=\(height)")
            return false
        }

        let maxKeyFrameInterval = max(1, min(fps, 30))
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
        VTSessionSetProperty(session, key: kVTCompressionPropertyKey_MaxKeyFrameIntervalDuration, value: NSNumber(value: 1.0))
        VTSessionSetProperty(session, key: kVTCompressionPropertyKey_AverageBitRate, value: NSNumber(value: bitrate))
        VTSessionSetProperty(session, key: kVTCompressionPropertyKey_DataRateLimits, value: dataRateLimits as CFArray)

        VTCompressionSessionPrepareToEncodeFrames(session)

        let poolAttrs: [CFString: Any] = [
            kCVPixelBufferPoolMinimumBufferCountKey: 4
        ]
        let pixelBufferAttrs: [CFString: Any] = [
            kCVPixelBufferPixelFormatTypeKey: Int(0x34323076 as OSType),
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
        logStderr("CMIO_READY width=\(width) height=\(height)")
        return true
    }

    func captureOutput(
        _ output: AVCaptureOutput,
        didOutput sampleBuffer: CMSampleBuffer,
        from connection: AVCaptureConnection
    ) {
        stateLock.lock()
        let currentStopped = stopped
        let currentMaxSize = maxSize
        let currentFps = targetFps
        let currentBitrate = targetBitrate
        let currentMinIntervalNs = minFrameIntervalNs
        let shouldReconfigure = needsEncoderReconfigure
        stateLock.unlock()

        if currentStopped {
            return
        }

        let nowNs = DispatchTime.now().uptimeNanoseconds
        if !shouldReconfigure && lastAcceptedNs > 0 && nowNs > lastAcceptedNs && (nowNs - lastAcceptedNs) < currentMinIntervalNs {
            return
        }

        guard let pixelBuffer = CMSampleBufferGetImageBuffer(sampleBuffer) else {
            return
        }

        let srcW = CVPixelBufferGetWidth(pixelBuffer)
        let srcH = CVPixelBufferGetHeight(pixelBuffer)
        guard srcW > 0, srcH > 0 else {
            return
        }

        let target = computeTargetEvenDimensions(srcWidth: srcW, srcHeight: srcH, maxSize: currentMaxSize)
        guard ensureEncoderLocked(
            width: target.width,
            height: target.height,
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
            if self.maxSize == currentMaxSize && self.targetFps == currentFps && self.targetBitrate == currentBitrate {
                self.needsEncoderReconfigure = false
            }
            stateLock.unlock()
        }

        lastAcceptedNs = nowNs

        var bufferToEncode: CVPixelBuffer = pixelBuffer
        if (srcW != target.width || srcH != target.height),
           let transfer = pixelTransferSession,
           let pool = pixelBufferPool {
            var scaledBuffer: CVPixelBuffer?
            let poolStatus = CVPixelBufferPoolCreatePixelBuffer(kCFAllocatorDefault, pool, &scaledBuffer)
            if poolStatus == kCVReturnSuccess, let dst = scaledBuffer {
                let transferStatus = VTPixelTransferSessionTransferImage(transfer, from: pixelBuffer, to: dst)
                if transferStatus == noErr {
                    bufferToEncode = dst
                }
            }
        }

        let pts = CMSampleBufferGetPresentationTimeStamp(sampleBuffer)
        let duration = CMSampleBufferGetDuration(sampleBuffer)
        var frameProperties: CFDictionary?
        if forceNextKeyFrame {
            forceNextKeyFrame = false
            frameProperties = [kVTEncodeFrameOptionKey_ForceKeyFrame: kCFBooleanTrue as Any] as CFDictionary
        }

        var flagsOut = VTEncodeInfoFlags()
        let encodeStatus = VTCompressionSessionEncodeFrame(
            session,
            imageBuffer: bufferToEncode,
            presentationTimeStamp: pts,
            duration: duration,
            frameProperties: frameProperties,
            sourceFrameRefcon: nil,
            infoFlagsOut: &flagsOut
        )
        if encodeStatus != noErr {
            logStderr("CMIO_WARN VTCompressionSessionEncodeFrame status=\(encodeStatus)")
        }
    }

    func handleEncodedSampleBuffer(_ sampleBuffer: CMSampleBuffer) {
        if isStopped() {
            return
        }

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
                var paramSize: Int = 0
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

        var lengthAtOffset: Int = 0
        var totalLength: Int = 0
        var dataPointer: UnsafeMutablePointer<Int8>?
        let blockStatus = CMBlockBufferGetDataPointer(
            dataBuffer,
            atOffset: 0,
            lengthAtOffsetOut: &lengthAtOffset,
            totalLengthOut: &totalLength,
            dataPointerOut: &dataPointer
        )
        guard totalLength > 0 else {
            return
        }

        if blockStatus == kCMBlockBufferNoErr, lengthAtOffset >= totalLength, let ptr = dataPointer {
            let u8Ptr = UnsafeRawPointer(ptr).assumingMemoryBound(to: UInt8.self)
            appendAvccNalUnits(
                from: u8Ptr,
                count: totalLength,
                nalHeaderLength: Int(nalHeaderLength),
                into: &outData
            )
        } else {
            var copied = [UInt8](repeating: 0, count: totalLength)
            let copyStatus = CMBlockBufferCopyDataBytes(
                dataBuffer,
                atOffset: 0,
                dataLength: totalLength,
                destination: &copied
            )
            guard copyStatus == kCMBlockBufferNoErr else {
                return
            }
            copied.withUnsafeBufferPointer { buf in
                if let base = buf.baseAddress {
                    appendAvccNalUnits(
                        from: base,
                        count: totalLength,
                        nalHeaderLength: Int(nalHeaderLength),
                        into: &outData
                    )
                }
            }
        }

        if outData.isEmpty {
            return
        }

        stdoutLock.lock()
        let ok = writeAllToStdout(outData)
        stdoutLock.unlock()
        if !ok {
            requestShutdown(exitCode: 0)
        }
    }
}

func parseCliArgs(_ args: [String]) -> CliConfig {
    var config = CliConfig()
    var i = 1
    while i < args.count {
        let arg = args[i]
        switch arg {
        case "--list":
            config.listMode = true
            i += 1
        case "--device":
            guard i + 1 < args.count else { failAndExit("Missing value for --device") }
            config.deviceId = args[i + 1]
            i += 2
        case "--name":
            guard i + 1 < args.count else { failAndExit("Missing value for --name") }
            config.deviceName = args[i + 1]
            i += 2
        case "--max-size":
            guard i + 1 < args.count, let v = Int(args[i + 1]), v >= 0 else {
                failAndExit("Invalid value for --max-size")
            }
            config.maxSize = v
            i += 2
        case "--fps":
            guard i + 1 < args.count, let v = Int(args[i + 1]), v >= 1 else {
                failAndExit("Invalid value for --fps")
            }
            config.fps = min(120, v)
            i += 2
        case "--bitrate":
            guard i + 1 < args.count, let v = Int(args[i + 1]), v >= 100_000 else {
                failAndExit("Invalid value for --bitrate")
            }
            config.bitrate = v
            i += 2
        default:
            failAndExit("Unknown argument: \(arg)")
        }
    }
    return config
}

signal(SIGPIPE, SIG_IGN)

let cliConfig = parseCliArgs(CommandLine.arguments)
enableScreenCaptureDevices()

if cliConfig.listMode {
    let devices = waitAndDiscoverDevices(maxWaitSeconds: 1.5, earlyStopAfter: 1.2)
    let infos = devices.map { device in
        CmioDeviceInfo(
            uniqueID: device.uniqueID,
            name: device.localizedName,
            modelID: device.modelID,
            hasMuxed: device.hasMediaType(.muxed),
            hasVideo: device.hasMediaType(.video)
        )
    }
    do {
        var jsonData = try JSONEncoder().encode(infos)
        jsonData.append(0x0A)
        _ = writeAllToStdout(jsonData)
        exit(0)
    } catch {
        failAndExit("Failed to encode device list JSON: \(error.localizedDescription)")
    }
}

guard let targetDeviceId = cliConfig.deviceId, !targetDeviceId.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
    failAndExit("Either --list or --device <uniqueID> is required")
}

guard let matchedDevice = waitForMatchingDevice(
    targetId: targetDeviceId,
    targetName: cliConfig.deviceName,
    maxWaitSeconds: 1.8
) else {
    failAndExit("No matching CoreMediaIO iOS device found for --device \(targetDeviceId)")
}

let capturer = CmioH264Capturer(
    device: matchedDevice,
    maxSize: cliConfig.maxSize,
    fps: cliConfig.fps,
    bitrate: cliConfig.bitrate
)

signal(SIGINT, SIG_IGN)
signal(SIGTERM, SIG_IGN)

let sigIntSource = DispatchSource.makeSignalSource(signal: SIGINT, queue: .main)
sigIntSource.setEventHandler {
    capturer.stop()
    exit(0)
}
sigIntSource.resume()

let sigTermSource = DispatchSource.makeSignalSource(signal: SIGTERM, queue: .main)
sigTermSource.setEventHandler {
    capturer.stop()
    exit(0)
}
sigTermSource.resume()

func handleStdinCommandLine(_ line: String, capturer: CmioH264Capturer) {
    let trimmed = line.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else {
        return
    }
    let tokens = trimmed.split(whereSeparator: { $0 == " " || $0 == "\t" })
    guard let command = tokens.first, command == "QUALITY" else {
        return
    }
    var parsedMaxSize: Int?
    var parsedFps: Int?
    var parsedBitrate: Int?
    for token in tokens.dropFirst() {
        let parts = token.split(separator: "=", maxSplits: 1)
        guard parts.count == 2 else { continue }
        let key = parts[0]
        guard let value = Int(parts[1]) else { continue }
        switch key {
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
    if let maxSize = parsedMaxSize, let fps = parsedFps, let bitrate = parsedBitrate,
       maxSize >= 0, fps >= 1, bitrate >= 100_000 {
        capturer.updateQuality(maxSize: maxSize, fps: fps, bitrate: bitrate)
    } else {
        logStderr("CMIO_WARN invalid QUALITY command: \(trimmed)")
    }
}

func startStdinControlLoop(capturer: CmioH264Capturer) {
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
                        handleStdinCommandLine(line, capturer: capturer)
                    }
                }
                if pending.count > 4096 {
                    pending.removeAll(keepingCapacity: true)
                }
            } else if bytesRead == 0 {
                // EOF (e.g. stdio: 'ignore' or parent closed stdin) — do not exit capture.
                if !pending.isEmpty, let line = String(data: pending, encoding: .utf8) {
                    handleStdinCommandLine(line, capturer: capturer)
                    pending.removeAll()
                }
                break
            } else {
                if errno == EINTR {
                    continue
                }
                break
            }
        }
    }
}

do {
    try capturer.start()
} catch {
    failAndExit("Failed to start CoreMediaIO capture: \(error.localizedDescription)")
}

startStdinControlLoop(capturer: capturer)

RunLoop.main.run()
`

export function computeCmioSourceHash(source: string = CMIO_HELPER_SWIFT_SOURCE): string {
    return createHash('sha256').update(source, 'utf8').digest('hex')
}

export const CMIO_HELPER_SOURCE_SHA256 = computeCmioSourceHash(CMIO_HELPER_SWIFT_SOURCE)

export interface CmioBinaryPaths {
    binDir: string
    binaryPath: string
    hashPath: string
    sourcePath: string
}

export function resolveCmioBinaryPaths(
    options: Pick<EnsureCmioCaptureBinaryOptions, 'homeDir' | 'binDir' | 'binaryPath'> = {}
): CmioBinaryPaths {
    const home = options.homeDir ?? osHomedir()
    const binDir = options.binDir ?? join(home, '.happy-next', 'wda', 'bin')
    const binaryPath = options.binaryPath ?? join(binDir, CMIO_HELPER_BINARY_NAME)
    return {
        binDir: dirname(binaryPath),
        binaryPath,
        hashPath: `${binaryPath}.sha256`,
        sourcePath: `${binaryPath}.swift`,
    }
}

export function buildCmioSwiftcArgs(sourcePath: string, binaryPath: string): string[] {
    return [
        '-O',
        '-swift-version',
        '5',
        '-framework',
        'Foundation',
        '-framework',
        'AVFoundation',
        '-framework',
        'CoreMedia',
        '-framework',
        'CoreMediaIO',
        '-framework',
        'CoreVideo',
        '-framework',
        'VideoToolbox',
        sourcePath,
        '-o',
        binaryPath,
    ]
}

export function buildCmioCaptureArgs(
    device: Pick<CmioCaptureDevice, 'uniqueID' | 'name'>,
    config: IosStreamQualityConfig
): string[] {
    const args = ['--device', device.uniqueID]
    const trimmedName = device.name.trim()
    if (trimmedName.length > 0) {
        args.push('--name', trimmedName)
    }
    args.push(
        '--max-size',
        String(config.maxHeight),
        '--fps',
        String(config.fps),
        '--bitrate',
        String(config.bitRateBps)
    )
    return args
}

/**
 * Computes scaled even output dimensions without upscaling beyond the source size.
 */
export function computeCmioScaledDimensions(
    srcWidth: number,
    srcHeight: number,
    maxSize: number
): IosPhysicalScreenSize {
    const safeW = Math.max(2, Math.floor(srcWidth))
    const safeH = Math.max(2, Math.floor(srcHeight))
    if (maxSize <= 0) {
        return {
            width: Math.max(2, Math.floor(safeW / 2) * 2),
            height: Math.max(2, Math.floor(safeH / 2) * 2),
        }
    }
    const safeMax = Math.max(2, Math.floor(maxSize))
    if (Math.max(safeW, safeH) <= safeMax) {
        return {
            width: Math.max(2, Math.floor(safeW / 2) * 2),
            height: Math.max(2, Math.floor(safeH / 2) * 2),
        }
    }
    return computeScaledEvenDimensions(safeW, safeH, safeMax)
}

function normalizeDeviceId(value: string | undefined): string {
    if (!value) {
        return ''
    }
    return value.trim().replace(/-/g, '').toLowerCase()
}

function normalizeDeviceName(value: string | undefined): string {
    if (!value) {
        return ''
    }
    return value.trim().toLowerCase()
}

function isIosDeviceModelId(modelID: string): boolean {
    return modelID.trim().toLowerCase() === 'ios device'
}

/**
 * Matches a CoreMediaIO USB capture device against a physical iOS device target:
 *   1. Exact `uniqueID` match against `udid` or `coreDeviceId` (case & hyphen insensitive)
 *   2. Exact `name` match against `localizedName` (case & outer-whitespace insensitive, unambiguous)
 *   3. Single-device fallback when strictly one `modelID == "iOS Device"` is enumerated
 */
export function matchCmioIosDevice(
    devices: readonly CmioCaptureDevice[],
    target: CmioDeviceMatchTarget
): CmioCaptureDevice | null {
    if (devices.length === 0) {
        return null
    }

    const udidNeedle = normalizeDeviceId(target.udid)
    if (udidNeedle) {
        const byUdid = devices.find((d) => normalizeDeviceId(d.uniqueID) === udidNeedle)
        if (byUdid) {
            return byUdid
        }
    }

    const coreDeviceIdNeedle = normalizeDeviceId(target.coreDeviceId)
    if (coreDeviceIdNeedle) {
        const byCoreId = devices.find((d) => normalizeDeviceId(d.uniqueID) === coreDeviceIdNeedle)
        if (byCoreId) {
            return byCoreId
        }
    }

    const nameNeedle = normalizeDeviceName(target.name)
    if (nameNeedle) {
        const byName = devices.filter((d) => normalizeDeviceName(d.name) === nameNeedle)
        if (byName.length === 1) {
            return byName[0]
        }
    }

    if (!nameNeedle) {
        const iosDevices = devices.filter((d) => isIosDeviceModelId(d.modelID))
        if (iosDevices.length === 1) {
            return iosDevices[0]
        }
    }

    return null
}

/**
 * Parses the JSON array emitted by `happy-ios-cmio-capture --list`.
 */
export function parseCmioDeviceListJson(raw: string): CmioCaptureDevice[] {
    const trimmed = raw.trim()
    if (!trimmed) {
        return []
    }
    let parsed: unknown
    try {
        parsed = JSON.parse(trimmed)
    } catch (error) {
        throw new IosEmulatorError(
            'emulator_helper_failed',
            `CoreMediaIO helper returned invalid JSON: ${error instanceof Error ? error.message : String(error)}`,
            { cause: error }
        )
    }
    if (!Array.isArray(parsed)) {
        throw new IosEmulatorError(
            'emulator_helper_failed',
            'CoreMediaIO helper --list output was not a JSON array.'
        )
    }
    const result: CmioCaptureDevice[] = []
    for (const entry of parsed) {
        if (!entry || typeof entry !== 'object') {
            continue
        }
        const record = entry as Record<string, unknown>
        const uniqueID = typeof record.uniqueID === 'string' ? record.uniqueID.trim() : ''
        if (!uniqueID) {
            continue
        }
        const name = typeof record.name === 'string' ? record.name : ''
        const modelID = typeof record.modelID === 'string' ? record.modelID : ''
        const hasMuxed = Boolean(record.hasMuxed)
        const hasVideo = Boolean(record.hasVideo)
        result.push({ uniqueID, name, modelID, hasMuxed, hasVideo })
    }
    return result
}

export function parseCmioReadyLine(line: string): IosPhysicalScreenSize | null {
    const match = CMIO_READY_RE.exec(line)
    if (!match) {
        return null
    }
    const width = Number.parseInt(match[1], 10)
    const height = Number.parseInt(match[2], 10)
    if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
        return null
    }
    return { width, height }
}

class H264BitReader {
    private bitOffset = 0

    constructor(private readonly data: Uint8Array) {}

    readBits(count: number): number | null {
        if (count <= 0 || count > 32) {
            return null
        }
        if (this.bitOffset + count > this.data.length * 8) {
            return null
        }
        let value = 0
        for (let i = 0; i < count; i += 1) {
            const byteIdx = this.bitOffset >> 3
            const bitIdx = 7 - (this.bitOffset & 7)
            value = (value << 1) | ((this.data[byteIdx] >> bitIdx) & 1)
            this.bitOffset += 1
        }
        return value >>> 0
    }

    readUE(): number | null {
        let leadingZeroBits = 0
        while (true) {
            const bit = this.readBits(1)
            if (bit === null) {
                return null
            }
            if (bit === 1) {
                break
            }
            leadingZeroBits += 1
            if (leadingZeroBits > 31) {
                return null
            }
        }
        if (leadingZeroBits === 0) {
            return 0
        }
        const suffix = this.readBits(leadingZeroBits)
        if (suffix === null) {
            return null
        }
        return (1 << leadingZeroBits) - 1 + suffix
    }

    readSE(): number | null {
        const codeNum = this.readUE()
        if (codeNum === null) {
            return null
        }
        const sign = (codeNum & 1) === 1 ? 1 : -1
        return sign * Math.ceil(codeNum / 2)
    }
}

function stripEmulationPreventionBytes(nalPayload: Uint8Array): Uint8Array {
    const out: number[] = []
    let zeroCount = 0
    for (let i = 0; i < nalPayload.length; i += 1) {
        const byte = nalPayload[i]
        if (zeroCount === 2 && byte === 0x03) {
            zeroCount = 0
            continue
        }
        out.push(byte)
        zeroCount = byte === 0x00 ? zeroCount + 1 : 0
    }
    return Uint8Array.from(out)
}

function findSpsNalBody(annexB: Buffer): Uint8Array | null {
    const len = annexB.length
    let i = 0
    while (i <= len - 4) {
        let scLen = 0
        if (annexB[i] === 0x00 && annexB[i + 1] === 0x00) {
            if (annexB[i + 2] === 0x00 && i + 3 < len && annexB[i + 3] === 0x01) {
                scLen = 4
            } else if (annexB[i + 2] === 0x01) {
                scLen = 3
            }
        }
        if (scLen === 0) {
            i += 1
            continue
        }
        const nalStart = i + scLen
        if (nalStart >= len) {
            break
        }
        // Locate next start code or end of buffer.
        let nalEnd = len
        for (let j = nalStart + 1; j <= len - 3; j += 1) {
            if (
                annexB[j] === 0x00 &&
                annexB[j + 1] === 0x00 &&
                (annexB[j + 2] === 0x01 ||
                    (j + 3 < len && annexB[j + 2] === 0x00 && annexB[j + 3] === 0x01))
            ) {
                nalEnd = j
                break
            }
        }
        const nalType = annexB[nalStart] & 0x1f
        if (nalType === 7 && nalEnd > nalStart + 1) {
            return annexB.subarray(nalStart + 1, nalEnd)
        }
        i = nalEnd
    }
    return null
}

const HIGH_PROFILE_IDCS = new Set([100, 110, 122, 244, 44, 83, 86, 118, 128, 138, 139, 134, 135])

/**
 * Parses decoded `(width, height)` from an Annex-B buffer containing an H.264 SPS (NAL type 7).
 */
export function parseH264SpsDimensions(annexB: Buffer): IosPhysicalScreenSize | null {
    const spsBody = findSpsNalBody(annexB)
    if (!spsBody || spsBody.length < 4) {
        return null
    }
    const rbsp = stripEmulationPreventionBytes(spsBody)
    const reader = new H264BitReader(rbsp)

    const profileIdc = reader.readBits(8)
    const constraintFlags = reader.readBits(8)
    const levelIdc = reader.readBits(8)
    const spsId = reader.readUE()
    if (profileIdc === null || constraintFlags === null || levelIdc === null || spsId === null) {
        return null
    }

    let chromaFormatIdc = 1
    let separateColourPlaneFlag = 0
    if (HIGH_PROFILE_IDCS.has(profileIdc)) {
        const cfi = reader.readUE()
        if (cfi === null) {
            return null
        }
        chromaFormatIdc = cfi
        if (chromaFormatIdc === 3) {
            const scpf = reader.readBits(1)
            if (scpf === null) {
                return null
            }
            separateColourPlaneFlag = scpf
        }
        if (
            reader.readUE() === null || // bit_depth_luma_minus8
            reader.readUE() === null || // bit_depth_chroma_minus8
            reader.readBits(1) === null // qpprime_y_zero_transform_bypass_flag
        ) {
            return null
        }
        const scalingMatrixPresent = reader.readBits(1)
        if (scalingMatrixPresent === null) {
            return null
        }
        if (scalingMatrixPresent === 1) {
            const count = chromaFormatIdc !== 3 ? 8 : 12
            for (let i = 0; i < count; i += 1) {
                const present = reader.readBits(1)
                if (present === null) {
                    return null
                }
                if (present === 1) {
                    const sizeOfList = i < 6 ? 16 : 64
                    let lastScale = 8
                    let nextScale = 8
                    for (let j = 0; j < sizeOfList; j += 1) {
                        if (nextScale !== 0) {
                            const delta = reader.readSE()
                            if (delta === null) {
                                return null
                            }
                            nextScale = (lastScale + delta + 256) % 256
                        }
                        lastScale = nextScale === 0 ? lastScale : nextScale
                    }
                }
            }
        }
    }

    if (reader.readUE() === null) {
        return null
    }
    const picOrderCntType = reader.readUE()
    if (picOrderCntType === null) {
        return null
    }
    if (picOrderCntType === 0) {
        if (reader.readUE() === null) {
            return null
        }
    } else if (picOrderCntType === 1) {
        if (
            reader.readBits(1) === null ||
            reader.readSE() === null ||
            reader.readSE() === null
        ) {
            return null
        }
        const numRefFramesInCycle = reader.readUE()
        if (numRefFramesInCycle === null || numRefFramesInCycle > 256) {
            return null
        }
        for (let i = 0; i < numRefFramesInCycle; i += 1) {
            if (reader.readSE() === null) {
                return null
            }
        }
    }

    if (reader.readUE() === null || reader.readBits(1) === null) {
        return null
    }
    const picWidthInMbsMinus1 = reader.readUE()
    const picHeightInMapUnitsMinus1 = reader.readUE()
    const frameMbsOnlyFlag = reader.readBits(1)
    if (
        picWidthInMbsMinus1 === null ||
        picHeightInMapUnitsMinus1 === null ||
        frameMbsOnlyFlag === null
    ) {
        return null
    }
    if (frameMbsOnlyFlag === 0 && reader.readBits(1) === null) {
        return null
    }
    if (reader.readBits(1) === null) {
        return null
    }
    const frameCroppingFlag = reader.readBits(1)
    if (frameCroppingFlag === null) {
        return null
    }

    let cropLeft = 0
    let cropRight = 0
    let cropTop = 0
    let cropBottom = 0
    if (frameCroppingFlag === 1) {
        const cl = reader.readUE()
        const cr = reader.readUE()
        const ct = reader.readUE()
        const cb = reader.readUE()
        if (cl === null || cr === null || ct === null || cb === null) {
            return null
        }
        cropLeft = cl
        cropRight = cr
        cropTop = ct
        cropBottom = cb
    }

    const chromaArrayType = separateColourPlaneFlag ? 0 : chromaFormatIdc
    const subWidthC = chromaArrayType === 1 || chromaArrayType === 2 ? 2 : 1
    const subHeightC = chromaArrayType === 1 ? 2 : 1
    const cropUnitX = chromaArrayType === 0 ? 1 : subWidthC
    const cropUnitY = (chromaArrayType === 0 ? 1 : subHeightC) * (2 - frameMbsOnlyFlag)

    const width = (picWidthInMbsMinus1 + 1) * 16 - (cropLeft + cropRight) * cropUnitX
    const height =
        (2 - frameMbsOnlyFlag) * (picHeightInMapUnitsMinus1 + 1) * 16 -
        (cropTop + cropBottom) * cropUnitY

    if (width <= 0 || height <= 0 || width > 16_384 || height > 16_384) {
        return null
    }
    return { width, height }
}

const inFlightCompiles = new Map<string, Promise<string>>()

function isBinaryHashUpToDate(
    binaryPath: string,
    hashPath: string,
    expectedHash: string,
    existsSyncFn: (path: string) => boolean,
    readFileSyncFn: (path: string, encoding: BufferEncoding) => string
): boolean {
    if (!existsSyncFn(binaryPath) || !existsSyncFn(hashPath)) {
        return false
    }
    try {
        const storedHash = readFileSyncFn(hashPath, 'utf8').trim()
        return storedHash === expectedHash
    } catch {
        return false
    }
}

function buildSwiftcCandidates(swiftcPath?: string, env?: NodeJS.ProcessEnv): string[] {
    const raw = [swiftcPath?.trim(), env?.HAPPY_SWIFTC_PATH?.trim(), '/usr/bin/swiftc', 'swiftc']
    const seen = new Set<string>()
    const result: string[] = []
    for (const candidate of raw) {
        if (candidate && !seen.has(candidate)) {
            seen.add(candidate)
            result.push(candidate)
        }
    }
    return result
}

async function compileCmioCaptureBinary(options: EnsureCmioCaptureBinaryOptions): Promise<string> {
    const source = options.source ?? CMIO_HELPER_SWIFT_SOURCE
    const expectedHash = computeCmioSourceHash(source)
    const { binDir, binaryPath, hashPath, sourcePath } = resolveCmioBinaryPaths(options)

    const existsSyncFn = options.existsSync ?? fsExistsSync
    const readFileSyncFn =
        options.readFileSync ??
        ((path: string, encoding: BufferEncoding) => fsReadFileSync(path, encoding))
    const writeFileSyncFn =
        options.writeFileSync ??
        ((path: string, data: string, encoding: BufferEncoding) =>
            fsWriteFileSync(path, data, encoding))
    const mkdirSyncFn =
        options.mkdirSync ??
        ((path: string, opts?: { recursive?: boolean }) => {
            fsMkdirSync(path, opts)
        })
    const runner = options.runner ?? defaultProcessRunner

    if (isBinaryHashUpToDate(binaryPath, hashPath, expectedHash, existsSyncFn, readFileSyncFn)) {
        return binaryPath
    }

    mkdirSyncFn(binDir, { recursive: true })
    writeFileSyncFn(sourcePath, source, 'utf8')

    const swiftcProgram = options.swiftcPath?.trim() || options.env?.HAPPY_SWIFTC_PATH?.trim() || 'swiftc'
    const args = buildCmioSwiftcArgs(sourcePath, binaryPath)

    let result
    try {
        result = await runner({
            program: swiftcProgram,
            args,
            env: options.env,
            timeoutMs: options.compileTimeoutMs ?? DEFAULT_COMPILE_TIMEOUT_MS,
        })
    } catch (error) {
        throw new IosEmulatorError(
            'emulator_helper_failed',
            `Failed to invoke \`${swiftcProgram}\` to compile CoreMediaIO helper: ${
                error instanceof Error ? error.message : String(error)
            }`,
            { cause: error }
        )
    }

    if (result.timedOut || result.code !== 0) {
        const detail = [result.stderr.trim(), result.stdout.trim()].filter(Boolean).join('\n')
        const reason = result.timedOut
            ? `\`${swiftcProgram}\` timed out compiling CoreMediaIO helper.`
            : `\`${swiftcProgram}\` failed with exit code ${String(result.code)}.`
        throw new IosEmulatorError(
            'emulator_helper_failed',
            detail ? `${reason}\n${detail.slice(-MAX_CAPTURED_STDERR_BYTES)}` : reason
        )
    }

    writeFileSyncFn(hashPath, `${expectedHash}\n`, 'utf8')
    return binaryPath
}

/**
 * Ensures the native CoreMediaIO Swift helper binary is compiled and cached under
 * `~/.happy-next/wda/bin/happy-ios-cmio-capture`. Returns immediately when the binary
 * exists and its `.sha256` matches the embedded Swift source.
 */
export async function ensureCmioCaptureBinary(
    options: EnsureCmioCaptureBinaryOptions = {}
): Promise<string> {
    const hostPlatform = options.platform ?? osPlatform()
    if (hostPlatform !== 'darwin') {
        throw new IosEmulatorError('emulator_not_macos', CMIO_REQUIRES_MACOS)
    }

    const hasCustomDeps =
        options.runner !== undefined ||
        options.existsSync !== undefined ||
        options.readFileSync !== undefined ||
        options.writeFileSync !== undefined ||
        options.mkdirSync !== undefined ||
        options.source !== undefined

    if (hasCustomDeps) {
        return compileCmioCaptureBinary(options)
    }

    const { binaryPath } = resolveCmioBinaryPaths(options)
    const existing = inFlightCompiles.get(binaryPath)
    if (existing) {
        return existing
    }

    const promise = compileCmioCaptureBinary(options).finally(() => {
        if (inFlightCompiles.get(binaryPath) === promise) {
            inFlightCompiles.delete(binaryPath)
        }
    })
    inFlightCompiles.set(binaryPath, promise)
    return promise
}

/**
 * Probes whether CoreMediaIO USB capture is available on the host (macOS + cached
 * up-to-date binary or working `swiftc`). Never throws.
 */
export async function probeCmioCaptureAvailability(
    options: ProbeCmioCaptureOptions = {}
): Promise<CmioCaptureAvailability> {
    const hostPlatform = options.platform ?? osPlatform()
    if (hostPlatform !== 'darwin') {
        return {
            available: false,
            reason: CMIO_REQUIRES_MACOS,
            binaryCached: false,
            swiftcAvailable: false,
        }
    }

    const source = options.source ?? CMIO_HELPER_SWIFT_SOURCE
    const expectedHash = computeCmioSourceHash(source)
    const { binaryPath, hashPath } = resolveCmioBinaryPaths(options)
    const existsSyncFn = options.existsSync ?? fsExistsSync
    const readFileSyncFn =
        options.readFileSync ??
        ((path: string, encoding: BufferEncoding) => fsReadFileSync(path, encoding))

    const binaryCached = isBinaryHashUpToDate(
        binaryPath,
        hashPath,
        expectedHash,
        existsSyncFn,
        readFileSyncFn
    )

    if (binaryCached) {
        return {
            available: true,
            binaryCached: true,
            binaryPath,
            swiftcAvailable: false,
        }
    }

    const runner = options.runner ?? defaultProcessRunner
    const candidates = buildSwiftcCandidates(options.swiftcPath, options.env ?? process.env)
    for (const candidate of candidates) {
        try {
            const result = await runner({
                program: candidate,
                args: ['--version'],
                env: options.env,
                timeoutMs: DEFAULT_PROBE_TIMEOUT_MS,
            })
            if (!result.timedOut && result.code === 0) {
                return {
                    available: true,
                    binaryCached: false,
                    binaryPath,
                    swiftcAvailable: true,
                    swiftcPath: candidate,
                }
            }
        } catch {
            // Try next candidate.
        }
    }

    return {
        available: false,
        reason: 'Swift compiler (`swiftc`) is unavailable. Install Xcode Command Line Tools (`xcode-select --install`).',
        binaryCached: false,
        binaryPath,
        swiftcAvailable: false,
    }
}

/**
 * Enumerates USB-connected CoreMediaIO iOS capture devices via `happy-ios-cmio-capture --list`.
 */
export async function listCmioIosDevices(
    options: ListCmioIosDevicesOptions = {}
): Promise<CmioCaptureDevice[]> {
    const hostPlatform = options.platform ?? osPlatform()
    if (hostPlatform !== 'darwin') {
        return []
    }

    const binaryPath = await ensureCmioCaptureBinary(options)
    const runner = options.runner ?? defaultProcessRunner

    let result
    try {
        result = await runner({
            program: binaryPath,
            args: ['--list'],
            env: options.env,
            timeoutMs: options.timeoutMs ?? DEFAULT_LIST_TIMEOUT_MS,
        })
    } catch (error) {
        throw new IosEmulatorError(
            'emulator_helper_failed',
            `Failed to execute CoreMediaIO helper \`${binaryPath} --list\`: ${
                error instanceof Error ? error.message : String(error)
            }`,
            { cause: error }
        )
    }

    if (result.timedOut || result.code !== 0) {
        const detail = result.stderr.trim()
        const base = result.timedOut
            ? 'CoreMediaIO helper `--list` timed out.'
            : `CoreMediaIO helper \`--list\` failed with exit code ${String(result.code)}.`
        throw new IosEmulatorError('emulator_helper_failed', detail ? `${base} ${detail}` : base)
    }

    return parseCmioDeviceListJson(result.stdout)
}

/**
 * Manages the native CoreMediaIO + VideoToolbox 60fps USB H.264 capture helper process,
 * delivering Annex-B H.264 config/keyframe/delta packets compatible with `IosFfmpegH264Stream`.
 */
export class IosCmioH264Stream {
    private readonly target: CmioDeviceMatchTarget
    private readonly callbacks: IosCmioH264StreamCallbacks
    private readonly options: IosCmioH264StreamOptions
    private readonly hostPlatform: NodeJS.Platform
    private readonly spawnFn: (
        command: string,
        args: readonly string[],
        options: SpawnOptions
    ) => ChildProcess
    private readonly idleFlushMs: number
    private readonly firstFrameTimeoutMs: number

    private qualityConfig: IosStreamQualityConfig
    private readonly assembler = new AnnexBH264StreamAssembler()
    private childProcess: ChildProcess | null = null
    private resolvedBinaryPath: string | null = null
    private matchedDevice: CmioCaptureDevice | null = null

    private idleFlushTimer: NodeJS.Timeout | null = null
    private firstFrameTimer: NodeJS.Timeout | null = null
    private restartTimer: NodeJS.Timeout | null = null

    private started = false
    private stopped = false
    private unavailableNotified = false
    private hasEmittedFrame = false
    private generation = 0
    private lastEmittedMeta: IosPhysicalScreenSize | null = null

    constructor(
        target: CmioDeviceMatchTarget,
        callbacks: IosCmioH264StreamCallbacks,
        options: IosCmioH264StreamOptions = {}
    ) {
        this.target = target
        this.callbacks = callbacks
        this.options = options
        this.hostPlatform = options.platform ?? osPlatform()
        this.spawnFn = options.spawnFn ?? spawn
        this.idleFlushMs = options.idleFlushMs ?? DEFAULT_IDLE_FLUSH_MS
        this.firstFrameTimeoutMs = options.firstFrameTimeoutMs ?? DEFAULT_FIRST_FRAME_TIMEOUT_MS
        this.qualityConfig = getIosStreamQualityConfig(
            options.quality ?? DEFAULT_IOS_STREAM_QUALITY
        )
    }

    getQuality(): IosStreamQualityConfig {
        return this.qualityConfig
    }

    getMatchedDevice(): CmioCaptureDevice | null {
        return this.matchedDevice
    }

    start(): void {
        if (this.started && !this.stopped) {
            return
        }
        this.stopped = false
        this.started = true
        this.unavailableNotified = false
        this.hasEmittedFrame = false
        this.matchedDevice = null
        this.resolvedBinaryPath = null
        this.lastEmittedMeta = null
        this.assembler.reset()

        const gen = ++this.generation
        void this.initializeAndStart(gen)
    }

    setQuality(preset: IosStreamQualityPreset): IosStreamQualityConfig {
        const nextConfig = getIosStreamQualityConfig(preset)
        const changed = nextConfig.preset !== this.qualityConfig.preset
        this.qualityConfig = nextConfig

        if (changed && this.started && !this.stopped && this.resolvedBinaryPath && this.matchedDevice) {
            const child = this.childProcess
            if (
                child &&
                child.exitCode == null &&
                child.signalCode == null &&
                child.stdin?.writable &&
                this.hasEmittedFrame
            ) {
                const command = `QUALITY maxSize=${nextConfig.maxHeight} fps=${nextConfig.fps} bitrate=${nextConfig.bitRateBps}\n`
                try {
                    child.stdin.write(command)
                    return this.qualityConfig
                } catch {
                    // Fall through to controlled restart if writing to stdin fails.
                }
            }

            const gen = ++this.generation
            const binaryPath = this.resolvedBinaryPath
            const device = this.matchedDevice
            this.restartHelperAfterExit(binaryPath, device, gen)
        }

        return this.qualityConfig
    }

    stop(): void {
        this.stopped = true
        this.started = false
        this.generation += 1
        this.clearIdleFlushTimer()
        this.clearFirstFrameTimer()
        this.clearRestartTimer()
        this.killChildProcess()
        this.assembler.reset()
        this.lastEmittedMeta = null
    }

    private async initializeAndStart(gen: number): Promise<void> {
        if (this.hostPlatform !== 'darwin') {
            this.notifyUnavailable(gen, CMIO_REQUIRES_MACOS)
            return
        }

        let binaryPath: string
        try {
            binaryPath = this.options.ensureBinary
                ? await this.options.ensureBinary()
                : await ensureCmioCaptureBinary(this.options)
        } catch (error) {
            const reason = error instanceof Error ? error.message : String(error)
            this.notifyUnavailable(gen, `CoreMediaIO helper unavailable: ${reason}`)
            return
        }

        if (this.isStale(gen)) {
            return
        }

        let matched: CmioCaptureDevice
        if (this.options.listDevices) {
            let devices: CmioCaptureDevice[]
            try {
                devices = await this.options.listDevices(binaryPath)
            } catch (error) {
                const reason = error instanceof Error ? error.message : String(error)
                this.notifyUnavailable(gen, `Failed to enumerate CoreMediaIO USB devices: ${reason}`)
                return
            }

            if (this.isStale(gen)) {
                return
            }

            const resolved = matchCmioIosDevice(devices, this.target)
            if (!resolved) {
                this.notifyUnavailable(
                    gen,
                    `No matching USB CoreMediaIO iOS device found for "${this.target.udid}" (${devices.length} candidate(s) enumerated).`
                )
                return
            }
            matched = resolved
        } else {
            // Spawn the native helper directly without a preceding `--list` subprocess:
            // invoking CoreMediaIO discovery in a short-lived process right before capture
            // can race macOS `iOSScreenCaptureAssistant` teardown and stall frame delivery.
            matched = {
                uniqueID: this.target.coreDeviceId?.trim() || this.target.udid,
                name: this.target.name?.trim() ?? '',
                modelID: 'iOS Device',
                hasMuxed: true,
                hasVideo: false,
            }
        }

        this.resolvedBinaryPath = binaryPath
        this.matchedDevice = matched
        this.spawnHelper(binaryPath, matched, gen)
    }

    private spawnHelper(binaryPath: string, device: CmioCaptureDevice, gen: number): void {
        if (this.isStale(gen)) {
            return
        }

        const args = buildCmioCaptureArgs(device, this.qualityConfig)
        let child: ChildProcess
        try {
            child = this.spawnFn(binaryPath, args, {
                stdio: ['pipe', 'pipe', 'pipe'],
                env: this.options.env ?? process.env,
            })
        } catch (error) {
            const reason = error instanceof Error ? error.message : String(error)
            this.notifyUnavailable(gen, `Failed to spawn CoreMediaIO helper: ${reason}`)
            return
        }

        child.stdin?.on('error', () => {
            // Ignore EPIPE / broken pipe errors if the helper exits concurrently with a stdin write.
        })

        this.childProcess = child
        let stderrBuffer = ''
        let stderrLinePending = ''
        let settled = false

        this.clearFirstFrameTimer()
        if (this.firstFrameTimeoutMs > 0) {
            this.firstFrameTimer = setTimeout(() => {
                this.firstFrameTimer = null
                if (this.isStale(gen) || this.childProcess !== child || this.hasEmittedFrame) {
                    return
                }
                settled = true
                this.killChildProcess()
                this.notifyUnavailable(
                    gen,
                    `CoreMediaIO helper produced no H.264 frames within ${this.firstFrameTimeoutMs}ms.`
                )
            }, this.firstFrameTimeoutMs)
            this.firstFrameTimer.unref?.()
        }

        const emitPacket = (packet: FfmpegH264Frame): void => {
            if (this.isStale(gen) || this.childProcess !== child) {
                return
            }
            if (packet.config) {
                const spsDims = parseH264SpsDimensions(packet.data)
                if (spsDims) {
                    this.emitMetaIfChanged(spsDims)
                }
            }
            this.hasEmittedFrame = true
            this.clearFirstFrameTimer()
            this.callbacks.onFrame(packet)
        }

        child.stdout?.on('data', (chunk: Buffer) => {
            if (this.isStale(gen) || this.childProcess !== child) {
                return
            }
            this.clearIdleFlushTimer()
            const packets = this.assembler.push(chunk)
            for (const packet of packets) {
                emitPacket(packet)
            }
            if (this.assembler.hasPending() && this.idleFlushMs > 0) {
                this.idleFlushTimer = setTimeout(() => {
                    this.idleFlushTimer = null
                    if (this.isStale(gen) || this.childProcess !== child) {
                        return
                    }
                    const flushed = this.assembler.flushTrailingVcl()
                    for (const packet of flushed) {
                        emitPacket(packet)
                    }
                }, this.idleFlushMs)
                this.idleFlushTimer.unref?.()
            }
        })

        child.stderr?.on('data', (chunk: Buffer) => {
            if (this.isStale(gen) || this.childProcess !== child) {
                return
            }
            const text = chunk.toString('utf8')
            if (stderrBuffer.length < MAX_CAPTURED_STDERR_BYTES) {
                stderrBuffer += text
                if (stderrBuffer.length > MAX_CAPTURED_STDERR_BYTES) {
                    stderrBuffer = stderrBuffer.slice(-MAX_CAPTURED_STDERR_BYTES)
                }
            }
            stderrLinePending += text
            const lines = stderrLinePending.split(/\r?\n/)
            stderrLinePending = lines.pop() ?? ''
            for (const line of lines) {
                const dims = parseCmioReadyLine(line)
                if (dims) {
                    this.emitMetaIfChanged(dims)
                }
            }
        })

        child.on('error', (error: Error) => {
            if (settled || this.isStale(gen) || this.childProcess !== child) {
                return
            }
            settled = true
            this.killChildProcess()
            if (!this.hasEmittedFrame) {
                this.notifyUnavailable(gen, `CoreMediaIO helper error: ${error.message}`)
            } else {
                this.callbacks.onError(`CoreMediaIO helper error: ${error.message}`)
            }
        })

        child.on('exit', (code, signal) => {
            if (settled || this.isStale(gen) || this.childProcess !== child) {
                return
            }
            settled = true
            this.clearIdleFlushTimer()
            this.clearFirstFrameTimer()
            this.childProcess = null

            if (stderrLinePending.trim().length > 0) {
                const dims = parseCmioReadyLine(stderrLinePending)
                if (dims) {
                    this.emitMetaIfChanged(dims)
                }
            }

            if (this.hasEmittedFrame) {
                const remaining = this.assembler.flush()
                for (const packet of remaining) {
                    this.callbacks.onFrame(packet)
                }
                const detail = stderrBuffer.trim()
                const suffix = detail ? `: ${detail}` : ''
                this.callbacks.onError(
                    `CoreMediaIO helper exited unexpectedly (code=${String(code)}, signal=${String(signal)})${suffix}`
                )
            } else {
                const detail = stderrBuffer.trim()
                const suffix = detail ? `: ${detail}` : ''
                this.notifyUnavailable(
                    gen,
                    `CoreMediaIO helper exited before producing frames (code=${String(code)}, signal=${String(signal)})${suffix}`
                )
            }
        })
    }

    private emitMetaIfChanged(meta: IosPhysicalScreenSize): void {
        if (
            this.lastEmittedMeta &&
            this.lastEmittedMeta.width === meta.width &&
            this.lastEmittedMeta.height === meta.height
        ) {
            return
        }
        this.lastEmittedMeta = meta
        this.callbacks.onMeta(meta)
    }

    private isStale(gen: number): boolean {
        return this.stopped || !this.started || gen !== this.generation
    }

    private notifyUnavailable(gen: number, reason: string): void {
        if (this.isStale(gen) || this.unavailableNotified) {
            return
        }
        this.unavailableNotified = true
        this.stopped = true
        this.started = false
        this.clearIdleFlushTimer()
        this.clearFirstFrameTimer()
        this.clearRestartTimer()
        this.killChildProcess()
        this.callbacks.onUnavailable(reason)
    }

    private clearIdleFlushTimer(): void {
        if (this.idleFlushTimer) {
            clearTimeout(this.idleFlushTimer)
            this.idleFlushTimer = null
        }
    }

    private clearFirstFrameTimer(): void {
        if (this.firstFrameTimer) {
            clearTimeout(this.firstFrameTimer)
            this.firstFrameTimer = null
        }
    }

    private clearRestartTimer(): void {
        if (this.restartTimer) {
            clearTimeout(this.restartTimer)
            this.restartTimer = null
        }
    }

    private restartHelperAfterExit(
        binaryPath: string,
        device: CmioCaptureDevice,
        gen: number
    ): void {
        this.clearRestartTimer()
        const prevProc = this.childProcess
        let prevExited =
            !prevProc || prevProc.exitCode !== null || prevProc.signalCode !== null
        const markPrevExited = (): void => {
            prevExited = true
        }
        if (prevProc && !prevExited) {
            prevProc.once('exit', markPrevExited)
            prevProc.once('close', markPrevExited)
        }

        this.killChildProcess()
        this.lastEmittedMeta = null
        this.hasEmittedFrame = false
        this.assembler.reset()

        if (prevProc) {
            prevProc.off('exit', markPrevExited)
            prevProc.off('close', markPrevExited)
            if (prevProc.exitCode !== null || prevProc.signalCode !== null) {
                prevExited = true
            }
        }

        if (prevExited || !prevProc) {
            if (!this.isStale(gen)) {
                this.spawnHelper(binaryPath, device, gen)
            }
            return
        }

        let launched = false
        const launchNext = (): void => {
            if (launched) {
                return
            }
            launched = true
            this.clearRestartTimer()
            prevProc.off('exit', launchNext)
            prevProc.off('close', launchNext)
            if (!this.isStale(gen)) {
                this.spawnHelper(binaryPath, device, gen)
            }
        }

        prevProc.once('exit', launchNext)
        prevProc.once('close', launchNext)
        this.restartTimer = setTimeout(launchNext, RESTART_EXIT_WAIT_TIMEOUT_MS)
        this.restartTimer.unref?.()
    }

    private killChildProcess(): void {
        this.clearIdleFlushTimer()
        this.clearFirstFrameTimer()
        const proc = this.childProcess
        this.childProcess = null
        if (!proc) {
            return
        }
        if (proc.exitCode == null && proc.signalCode == null) {
            try {
                proc.kill('SIGTERM')
            } catch {
                // Already exited.
            }

            const killTimer = setTimeout(() => {
                if (proc.exitCode == null && proc.signalCode == null) {
                    try {
                        proc.kill('SIGKILL')
                    } catch {
                        // Already exited.
                    }
                }
            }, SIGKILL_FALLBACK_MS)
            killTimer.unref?.()
            proc.once('exit', () => {
                clearTimeout(killTimer)
            })
        }
    }
}
