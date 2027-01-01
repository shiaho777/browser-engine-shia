import AppKit
import AVFoundation
import CoreGraphics
import CoreMedia
import CoreVideo
import Foundation
import ScreenCaptureKit

struct ScreenSample: Encodable {
    let time: Double
    let received: Double
    let luminance: Double
    let displayTime: UInt64?
    let displayTimeSeconds: Double?
}

struct AudioSample: Encodable {
    let time: Double
    let received: Double
    let frames: Int
    let sampleRate: Double
    let peak: Float
    let firstSignal: Double?
}

struct CapturedWindow: Encodable {
    let pid: Int32
    let window: UInt32
    let layer: Int
    let width: Int
    let height: Int
}

struct SampleBatch: Encodable {
    let screen: [ScreenSample]
    let audio: [AudioSample]
    let screenStatus: [Int: Int]
}

enum CaptureError: Error {
    case invalidArguments
    case permissionUnavailable
    case windowUnavailable
}

final class Samples: NSObject, SCStreamOutput, SCStreamDelegate, @unchecked Sendable {
    let queue = DispatchQueue(label: "shia.av.capture")
    let x: Int
    let y: Int
    private var screen: [ScreenSample] = []
    private var audio: [AudioSample] = []
    private var screenStatus: [Int: Int] = [:]
    private var streamError: (any Error)?

    init(x: Int, y: Int) {
        self.x = x
        self.y = y
    }

    func drain() -> SampleBatch {
        queue.sync {
            let batch = SampleBatch(screen: screen, audio: audio, screenStatus: screenStatus)
            screen = []
            audio = []
            screenStatus = [:]
            return batch
        }
    }

    func failure() -> (any Error)? {
        queue.sync { streamError }
    }

    func stream(_ stream: SCStream, didStopWithError error: any Error) {
        queue.async { self.streamError = error }
    }

    func stream(_ stream: SCStream, didOutputSampleBuffer sample: CMSampleBuffer, of type: SCStreamOutputType) {
        guard sample.isValid else { return }
        let time = sample.presentationTimeStamp.seconds
        let received = CMClockGetTime(CMClockGetHostTimeClock()).seconds
        guard time.isFinite, received.isFinite else { return }
        if type == .screen {
            guard let attachments = (CMSampleBufferGetSampleAttachmentsArray(sample, createIfNecessary: false)
                                     as? [[SCStreamFrameInfo: Any]])?.first,
                  let status = attachments[.status] as? Int else { return }
            screenStatus[status, default: 0] += 1
            guard SCFrameStatus(rawValue: status) == .complete, let pixel = sample.imageBuffer,
                  x < CVPixelBufferGetWidth(pixel) - 4, y < CVPixelBufferGetHeight(pixel) - 4 else { return }
            guard CVPixelBufferLockBaseAddress(pixel, .readOnly) == kCVReturnSuccess else { return }
            defer { CVPixelBufferUnlockBaseAddress(pixel, .readOnly) }
            guard let bytes = CVPixelBufferGetBaseAddress(pixel)?.assumingMemoryBound(to: UInt8.self) else { return }
            let stride = CVPixelBufferGetBytesPerRow(pixel)
            var sum = 0
            for row in y..<(y + 4) {
                for column in x..<(x + 4) {
                    let pixelOffset = row * stride + column * 4
                    sum += Int(bytes[pixelOffset]) + Int(bytes[pixelOffset + 1]) + Int(bytes[pixelOffset + 2])
                }
            }
            let displayTime = (attachments[.displayTime] as? NSNumber)?.uint64Value
            let displayTimeSeconds: Double? = displayTime.flatMap { $0 == 0 ? nil : CMClockMakeHostTimeFromSystemUnits($0).seconds }
            screen.append(ScreenSample(time: time, received: received, luminance: Double(sum) / 48,
                                       displayTime: displayTime, displayTimeSeconds: displayTimeSeconds))
        } else if type == .audio {
            try? sample.withAudioBufferList { list, _ in
                guard let formatDescription = sample.formatDescription?.audioStreamBasicDescription,
                      let format = AVAudioFormat(standardFormatWithSampleRate: formatDescription.mSampleRate,
                                                 channels: formatDescription.mChannelsPerFrame),
                      let buffer = AVAudioPCMBuffer(pcmFormat: format, bufferListNoCopy: list.unsafePointer),
                      let planes = buffer.floatChannelData else { return }
                let frames = Int(buffer.frameLength)
                let samples = planes[0]
                var first: Int?
                var peak: Float = 0
                for i in 0..<frames {
                    let value = abs(samples[i])
                    peak = max(peak, value)
                    if first == nil && value >= 0.006 { first = i }
                }
                audio.append(AudioSample(time: time, received: received, frames: frames, sampleRate: format.sampleRate,
                                         peak: peak, firstSignal: first.map { time + Double($0) / format.sampleRate }))
            }
        }
    }
}

@main
enum Capture {
    @MainActor
    static func main() async {
        do {
            try await capture()
        } catch {
            let detail = String(describing: error) + "\n"
            FileHandle.standardError.write(Data(detail.utf8))
            let nativeError = error as NSError
            let stopped = nativeError.domain == SCStreamError.errorDomain && nativeError.code == SCStreamError.Code.userStopped.rawValue
            exit(stopped ? 2 : 1)
        }
    }

    @MainActor
    static func capture() async throws {
        let args = CommandLine.arguments
        guard args.count == 6, let pid = Int32(args[1]), let seconds = Int(args[2]),
              let x = Int(args[3]), let y = Int(args[4]), pid > 0, seconds > 0, x >= 0, y >= 0 else {
            throw CaptureError.invalidArguments
        }
        guard CGPreflightScreenCaptureAccess() else { throw CaptureError.permissionUnavailable }
        _ = NSApplication.shared
        let clock = ContinuousClock()
        let deadline = clock.now + .seconds(3)
        let allowFloating = ProcessInfo.processInfo.environment["SHIA_NATIVE_CAPTURE_FLOATING"] == "1"
        var selected: SCWindow?
        while clock.now < deadline && selected == nil {
            let content = try await SCShareableContent.excludingDesktopWindows(true, onScreenWindowsOnly: true)
            let windows = content.windows.filter { $0.owningApplication?.processID == pid && (allowFloating || $0.windowLayer == 0) }
            if windows.count == 1 { selected = windows[0] }
            else { try await clock.sleep(for: .milliseconds(70)) }
        }
        guard let window = selected else { throw CaptureError.windowUnavailable }
        let filter = SCContentFilter(desktopIndependentWindow: window)
        let options = SCStreamConfiguration()
        options.width = Int(filter.contentRect.width.rounded())
        options.height = Int(filter.contentRect.height.rounded())
        options.minimumFrameInterval = CMTime(value: 1, timescale: 60)
        options.pixelFormat = kCVPixelFormatType_32BGRA
        options.queueDepth = 4
        options.showsCursor = false
        options.ignoreShadowsSingleWindow = true
        options.capturesAudio = true
        options.excludesCurrentProcessAudio = true
        options.sampleRate = 48000
        options.channelCount = 2
        if #available(macOS 15.0, *) { options.captureMicrophone = false }
        let samples = Samples(x: x, y: y)
        let stream = SCStream(filter: filter, configuration: options, delegate: samples)
        try stream.addStreamOutput(samples, type: .screen, sampleHandlerQueue: samples.queue)
        try stream.addStreamOutput(samples, type: .audio, sampleHandlerQueue: samples.queue)
        let file = URL(fileURLWithPath: args[5])
        try Data().write(to: file)
        let journal = try FileHandle(forWritingTo: file)
        defer { try? journal.close() }
        let encoder = JSONEncoder()
        func append<T: Encodable>(_ entry: T) throws {
            var line = try encoder.encode(entry)
            line.append(10)
            try journal.write(contentsOf: line)
        }
        try append(CapturedWindow(pid: pid, window: window.windowID, layer: window.windowLayer,
                                  width: options.width, height: options.height))
        try await stream.startCapture()
        FileHandle.standardOutput.write(Data("ready\n".utf8))
        let end = clock.now + .seconds(seconds)
        while clock.now < end {
            try await clock.sleep(until: min(end, clock.now + .seconds(1)))
            try append(samples.drain())
            if let error = samples.failure() { throw error }
        }
        try await stream.stopCapture()
        try append(samples.drain())
    }
}
