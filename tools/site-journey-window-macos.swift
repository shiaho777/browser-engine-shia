import AppKit
import CoreGraphics
import Foundation
import ImageIO
import ScreenCaptureKit
import UniformTypeIdentifiers

struct WindowCaptureError: LocalizedError {
    let message: String

    var errorDescription: String? { message }
}

@main
enum JourneyWindowCapture {
    @MainActor
    static func main() async {
        do {
            let args = CommandLine.arguments
            if args.count == 2 && args[1] == "--check" {
                try report([
                    "screenCapture": CGPreflightScreenCaptureAccess(),
                    "systemInput": CGPreflightPostEventAccess(),
                ])
                return
            }
            guard args.count == 6, let pid = Int32(args[1]), pid > 0,
                  let width = Int(args[2]), width > 0, let height = Int(args[3]), height > 0,
                  let windowId = UInt32(args[4]) else {
                throw WindowCaptureError(message: "Specify the browser process ID, viewport, window ID and output PNG path")
            }
            guard CGPreflightScreenCaptureAccess() else {
                throw WindowCaptureError(message: "macOS screen capture permission is unavailable")
            }
            _ = NSApplication.shared
            let window = try await visibleWindow(pid: pid, width: width, height: height, windowId: windowId)
            let filter = SCContentFilter(desktopIndependentWindow: window)
            let rect = filter.contentRect
            let scale = Double(filter.pointPixelScale)
            let configuration = SCStreamConfiguration()
            configuration.width = Int((rect.width * scale).rounded())
            configuration.height = Int((rect.height * scale).rounded())
            configuration.showsCursor = false
            configuration.ignoreShadowsSingleWindow = true
            let image = try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: configuration)
            let output = URL(fileURLWithPath: args[5])
            guard let destination = CGImageDestinationCreateWithURL(output as CFURL, UTType.png.identifier as CFString, 1, nil) else {
                throw WindowCaptureError(message: "Could not open the window screenshot output")
            }
            CGImageDestinationAddImage(destination, image, nil)
            guard CGImageDestinationFinalize(destination) else {
                throw WindowCaptureError(message: "Could not write the window screenshot")
            }
            try report(["pid": pid, "windowId": window.windowID, "width": image.width, "height": image.height, "scale": scale])
        } catch {
            FileHandle.standardError.write(Data((error.localizedDescription + "\n").utf8))
            exit(1)
        }
    }

    @MainActor
    static func visibleWindow(pid: Int32, width: Int, height: Int, windowId: UInt32) async throws -> SCWindow {
        let clock = ContinuousClock()
        let deadline = clock.now + .seconds(2)
        while true {
            let content = try await SCShareableContent.excludingDesktopWindows(true, onScreenWindowsOnly: true)
            let candidates = content.windows.filter {
                $0.owningApplication?.processID == pid && $0.windowLayer == 0 &&
                (windowId == 0 || $0.windowID == windowId)
            }
            let windows = candidates.filter {
                $0.frame.width == CGFloat(width) && $0.frame.height > CGFloat(height)
            }
            if windows.count == 1, let window = windows.first {
                return window
            }
            if windows.count > 1 || clock.now >= deadline {
                let sizes = candidates.map { "\(Int($0.frame.width))×\(Int($0.frame.height))" }.joined(separator: ", ")
                let detail = sizes.isEmpty ? "" : " (\(sizes))"
                throw WindowCaptureError(message: "Expected one visible matching window for process \(pid), found \(windows.count) among \(candidates.count) candidates\(detail)")
            }
            try await clock.sleep(for: .milliseconds(60))
        }
    }

    static func report(_ value: [String: Any]) throws {
        let json = try JSONSerialization.data(withJSONObject: value)
        FileHandle.standardOutput.write(json)
    }
}
