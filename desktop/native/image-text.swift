import Foundation
import ImageIO
import Vision
import zlib
import Darwin

// Bounded stdin and one JSON result. OCR never writes files; availability mode may
// request an iCloud download only for a source already admitted to the queue.
func emit(_ result: [String: Any]) {
    if let data = try? JSONSerialization.data(withJSONObject: result, options: [.sortedKeys]) {
        FileHandle.standardOutput.write(data)
    }
}
func fail(_ code: String) -> Never { emit(["error": code]); exit(1) }

// Promised-item APIs are valid inside a metadata-only coordinated read. This
// intentionally does not acquire a content read, which would start a download.
func metadataOnly(_ url: URL, _ keys: Set<URLResourceKey>) throws -> URLResourceValues {
    if (try? url.resourceValues(forKeys: [.isSymbolicLinkKey]).isSymbolicLink) == true {
        throw NSError(domain: NSCocoaErrorDomain, code: NSFileReadUnsupportedSchemeError)
    }
    var coordinationError: NSError?
    var result: Result<URLResourceValues, Error>?
    NSFileCoordinator().coordinate(readingItemAt: url, options: [.immediatelyAvailableMetadataOnly], error: &coordinationError) { availableURL in
        result = Result {
            guard availableURL.standardizedFileURL.resolvingSymlinksInPath() == url.standardizedFileURL.resolvingSymlinksInPath() else {
                throw NSError(domain: NSCocoaErrorDomain, code: NSFileReadNoPermissionError)
            }
            return try availableURL.promisedItemResourceValues(forKeys: keys)
        }
    }
    if let error = coordinationError { throw error }
    guard let result = result else { throw NSError(domain: NSCocoaErrorDomain, code: NSFileReadUnknownError) }
    return try result.get()
}

func resolvePlaceholder(_ input: Data) -> [String: Any] {
    guard let object = try? JSONSerialization.jsonObject(with: input) as? [String: Any],
          let file = object["path"] as? String, file.hasPrefix("/"), !file.contains("\0"), file.utf8.count <= 4096,
          object["requestDownload"] as? Bool == false else { return ["error": "invalid_path"] }
    let physical = URL(fileURLWithPath: file)
    let name = physical.lastPathComponent
    guard name.hasPrefix("."), name.hasSuffix(".icloud"), name.count > 8 else { return ["source": NSNull()] }
    let original = String(name.dropFirst().dropLast(7))
    guard !original.hasPrefix(".") else { return ["source": NSNull()] }
    do {
        let raw = try physical.resourceValues(forKeys: [.isRegularFileKey, .isSymbolicLinkKey])
        guard raw.isRegularFile == true, raw.isSymbolicLink != true else { return ["source": NSNull()] }
        let logical = physical.deletingLastPathComponent().appendingPathComponent(original)
        let values = try metadataOnly(logical, [.isUbiquitousItemKey, .isRegularFileKey, .isSymbolicLinkKey])
        guard values.isUbiquitousItem == true, values.isRegularFile == true, values.isSymbolicLink != true else { return ["source": NSNull()] }
        return ["source": logical.path]
    } catch {
        let error = error as NSError
        if error.domain == NSCocoaErrorDomain && [NSFileNoSuchFileError, NSFileReadNoSuchFileError].contains(error.code) {
            return ["source": NSNull()]
        }
        return ["error": "metadata_unavailable"]
    }
}

func sourceAvailability(_ input: Data) -> [String: Any] {
    guard let object = try? JSONSerialization.jsonObject(with: input) as? [String: Any],
          let file = object["path"] as? String, file.hasPrefix("/"), !file.contains("\0"), file.utf8.count <= 4096,
          let requestDownload = object["requestDownload"] as? Bool else { return ["state": "unavailable", "reason": "invalid_path"] }
    let keys: Set<URLResourceKey> = [.isUbiquitousItemKey, .isRegularFileKey, .isSymbolicLinkKey,
        .ubiquitousItemDownloadingStatusKey, .ubiquitousItemIsDownloadingKey,
        .ubiquitousItemDownloadRequestedKey, .ubiquitousItemDownloadingErrorKey]
    let url = URL(fileURLWithPath: file)
    do {
        let values = try metadataOnly(url, keys)
        guard values.isSymbolicLink != true else { return ["state": "unavailable", "reason": "unsupported_file"] }
        if values.isUbiquitousItem != true {
            return values.isRegularFile == true ? ["state": "ready"] : ["state": "unavailable", "reason": "unsupported_file"]
        }
        // A stale local copy (downloaded) is not the current source. Do not parse
        // partial/stale bytes while the OS is replacing them.
        if values.ubiquitousItemIsDownloading == true { return ["state": "downloading"] }
        if values.ubiquitousItemDownloadingStatus == .current {
            return values.isRegularFile == true ? ["state": "ready"] : ["state": "unavailable", "reason": "unsupported_file"]
        }
        if values.ubiquitousItemDownloadingError != nil { return ["state": "unavailable", "reason": "download_failed"] }
        guard [.notDownloaded, .downloaded].contains(values.ubiquitousItemDownloadingStatus) else {
            return ["state": "unavailable", "reason": "unknown_cloud_state"]
        }
        if requestDownload && values.ubiquitousItemDownloadRequested != true {
            do { try FileManager.default.startDownloadingUbiquitousItem(at: url) }
            catch { return ["state": "unavailable", "reason": "download_failed"] }
        }
        // A request being accepted is not evidence of download completion.
        return ["state": "waiting_download"]
    } catch {
        let error = error as NSError
        let missing = error.domain == NSCocoaErrorDomain && [NSFileNoSuchFileError, NSFileReadNoSuchFileError].contains(error.code)
        return ["state": "unavailable", "reason": missing ? "missing" : "access_failed"]
    }
}

enum SourceReadFailure: Error { case code(String) }
func sameFileRevision(_ left: stat, _ right: stat) -> Bool {
    left.st_dev == right.st_dev && left.st_ino == right.st_ino && left.st_size == right.st_size &&
    left.st_mtimespec.tv_sec == right.st_mtimespec.tv_sec && left.st_mtimespec.tv_nsec == right.st_mtimespec.tv_nsec &&
    left.st_ctimespec.tv_sec == right.st_ctimespec.tv_sec && left.st_ctimespec.tv_nsec == right.st_ctimespec.tv_nsec
}
func readStableBytes(_ url: URL, _ expected: stat, _ maxBytes: Int) throws -> Data {
    let descriptor = Darwin.open(url.path, O_RDONLY | O_NOFOLLOW | O_NONBLOCK)
    guard descriptor >= 0 else { throw SourceReadFailure.code("access_failed") }
    defer { Darwin.close(descriptor) }
    var before = stat()
    guard fstat(descriptor, &before) == 0, before.st_mode & mode_t(S_IFMT) == mode_t(S_IFREG) else { throw SourceReadFailure.code("unsupported_file") }
    guard before.st_size > 0, before.st_size <= maxBytes else { throw SourceReadFailure.code("source_size") }
    guard sameFileRevision(expected, before) else { throw SourceReadFailure.code("source_changed") }
    var data = Data(); data.reserveCapacity(Int(before.st_size))
    var chunk = [UInt8](repeating: 0, count: 64 * 1024)
    while data.count <= before.st_size {
        let requested = min(chunk.count, Int(before.st_size) + 1 - data.count)
        let count = chunk.withUnsafeMutableBytes { pointer in Darwin.read(descriptor, pointer.baseAddress!, requested) }
        if count < 0 { if errno == EINTR { continue }; throw SourceReadFailure.code("access_failed") }
        if count == 0 { break }
        data.append(contentsOf: chunk.prefix(count))
    }
    var after = stat(); var currentPath = stat()
    guard data.count == before.st_size, fstat(descriptor, &after) == 0, lstat(url.path, &currentPath) == 0,
          sameFileRevision(before, after), sameFileRevision(before, currentPath),
          currentPath.st_mode & mode_t(S_IFMT) == mode_t(S_IFREG) else { throw SourceReadFailure.code("source_changed") }
    return data
}

// A short JSON header followed by raw bytes. Nothing is emitted until a complete,
// consistent read has finished; no base64 expansion and no temporary source file.
func emitSource(_ header: [String: Any], _ data: Data = Data()) {
    guard let json = try? JSONSerialization.data(withJSONObject: header, options: [.sortedKeys]) else { return }
    FileHandle.standardOutput.write(json); FileHandle.standardOutput.write(Data([10]))
    if !data.isEmpty { FileHandle.standardOutput.write(data) }
}
func readSource(_ input: Data) {
    guard let object = try? JSONSerialization.jsonObject(with: input) as? [String: Any],
          let file = object["path"] as? String, file.hasPrefix("/"), !file.contains("\0"), file.utf8.count <= 4096,
          let maxBytes = object["maxBytes"] as? Int, maxBytes > 0, maxBytes <= 256 * 1024 * 1024 else {
        emitSource(["state": "unavailable", "reason": "invalid_path"]); return
    }
    let metadataInput = try! JSONSerialization.data(withJSONObject: ["path": file, "requestDownload": false])
    let availability = sourceAvailability(metadataInput)
    guard availability["state"] as? String == "ready" else { emitSource(availability); return }
    let url = URL(fileURLWithPath: file)
    let expectedURL = url.standardizedFileURL.resolvingSymlinksInPath()
    var expected = stat()
    guard lstat(file, &expected) == 0, expected.st_mode & mode_t(S_IFMT) == mode_t(S_IFREG) else {
        emitSource(["state": "unavailable", "reason": "source_changed"]); return
    }
    var coordinationError: NSError?
    var result: Result<Data, Error>?
    NSFileCoordinator().coordinate(readingItemAt: url, options: [.withoutChanges], error: &coordinationError) { availableURL in
        result = Result {
            guard availableURL.standardizedFileURL.resolvingSymlinksInPath() == expectedURL else { throw SourceReadFailure.code("source_changed") }
            let values = try availableURL.resourceValues(forKeys: [.isUbiquitousItemKey, .ubiquitousItemDownloadingStatusKey, .ubiquitousItemIsDownloadingKey])
            if values.isUbiquitousItem == true && (values.ubiquitousItemDownloadingStatus != .current || values.ubiquitousItemIsDownloading == true) {
                throw SourceReadFailure.code("not_ready")
            }
            return try readStableBytes(availableURL, expected, maxBytes)
        }
    }
    if coordinationError != nil { emitSource(["state": "unavailable", "reason": "access_failed"]); return }
    do {
        guard let result = result else { throw SourceReadFailure.code("access_failed") }
        let bytes = try result.get()
        emitSource(["state": "ready", "byteLength": bytes.count], bytes)
    } catch SourceReadFailure.code(let code) {
        if code == "not_ready" { emitSource(["state": "waiting_download"]) }
        else { emitSource(["state": "unavailable", "reason": code]) }
    } catch { emitSource(["state": "unavailable", "reason": "access_failed"]) }
}

// ImageIO intentionally tolerates truncated downloads. Require a complete container
// as well as decoding, so a half-synced screenshot cannot become the retained original.
func completeContainer(_ data: Data) -> Bool {
    let bytes = [UInt8](data)
    if bytes.starts(with: [0xff, 0xd8]) { return bytes.count >= 4 && bytes.suffix(2) == [0xff, 0xd9] }
    guard bytes.starts(with: [137, 80, 78, 71, 13, 10, 26, 10]) else { return false }
    func uint32(_ at: Int) -> UInt32 { bytes[at..<at+4].reduce(UInt32(0)) { ($0 << 8) | UInt32($1) } }
    var cursor = 8
    var hasData = false
    while cursor + 12 <= bytes.count {
        let length = Int(uint32(cursor))
        guard length <= bytes.count - cursor - 12 else { return false }
        let type = String(bytes: bytes[(cursor+4)..<(cursor+8)], encoding: .ascii)
        if cursor == 8 && (type != "IHDR" || length != 13) { return false }
        let expected = uint32(cursor + 8 + length)
        let actual = bytes.withUnsafeBufferPointer { pointer in crc32(0, pointer.baseAddress! + cursor + 4, uInt(length + 4)) }
        guard UInt32(actual) == expected else { return false }
        cursor += 12 + length
        if type == "IDAT" { hasData = true }
        if type == "IEND" { return length == 0 && hasData && cursor == bytes.count }
    }
    return false
}

@available(macOS 13.0, *)
func recognize(_ bytes: Data) throws -> [String: Any] {
    guard completeContainer(bytes) else { fail("invalid_image") }
    guard let source = CGImageSourceCreateWithData(bytes as CFData, nil),
          CGImageSourceGetStatus(source) == .statusComplete,
          CGImageSourceGetCount(source) == 1,
          let type = CGImageSourceGetType(source) as String?, ["public.png", "public.jpeg"].contains(type),
          let properties = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any],
          let width = properties[kCGImagePropertyPixelWidth] as? Int,
          let height = properties[kCGImagePropertyPixelHeight] as? Int,
          width > 0, height > 0, width <= 20000, height <= 20000, width * height <= 40_000_000,
          let image = CGImageSourceCreateImageAtIndex(source, 0, [kCGImageSourceShouldCacheImmediately: true] as CFDictionary),
          CGImageSourceGetStatusAtIndex(source, 0) == .statusComplete else {
        fail("invalid_image")
    }
    let request = VNRecognizeTextRequest()
    request.revision = VNRecognizeTextRequestRevision3
    request.recognitionLevel = .accurate
    request.usesLanguageCorrection = true
    let supported = try request.supportedRecognitionLanguages()
    request.recognitionLanguages = ["zh-Hans", "zh-Hant", "en-US"].filter { supported.contains($0) }
    request.automaticallyDetectsLanguage = true
    let orientation = CGImagePropertyOrientation(rawValue: (properties[kCGImagePropertyOrientation] as? UInt32) ?? 1) ?? .up
    if CommandLine.arguments.dropFirst() == ["--validate"] {
        return ["width": width, "height": height, "format": type == "public.png" ? "png" : "jpeg",
                "orientation": orientation.rawValue, "revision": request.revision, "languages": request.recognitionLanguages, "lines": []]
    }
    try VNImageRequestHandler(cgImage: image, orientation: orientation, options: [:]).perform([request])
    let lines: [[String: Any]] = (request.results ?? []).compactMap { observation in
        guard let candidate = observation.topCandidates(1).first, !candidate.string.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return nil }
        let box = observation.boundingBox
        return ["text": candidate.string, "confidence": candidate.confidence,
                "box": [box.origin.x, box.origin.y, box.size.width, box.size.height]]
    }
    return ["width": width, "height": height, "format": type == "public.png" ? "png" : "jpeg",
            "orientation": orientation.rawValue, "revision": request.revision,
            "languages": request.recognitionLanguages, "lines": lines]
}

let availabilityMode = CommandLine.arguments.dropFirst() == ["--source-availability"]
let placeholderMode = CommandLine.arguments.dropFirst() == ["--resolve-placeholder"]
let readMode = CommandLine.arguments.dropFirst() == ["--read-source"]
let inputLimit = availabilityMode || placeholderMode || readMode ? 16 * 1024 : 64 * 1024 * 1024
var bytes = Data()
while true {
    let chunk = FileHandle.standardInput.readData(ofLength: 64 * 1024)
    if chunk.isEmpty { break }
    if bytes.count + chunk.count > inputLimit { fail(availabilityMode ? "invalid_path" : "image_too_large") }
    bytes.append(chunk)
}
if availabilityMode { emit(sourceAvailability(bytes)); exit(0) }
if placeholderMode { emit(resolvePlaceholder(bytes)); exit(0) }
if readMode { readSource(bytes); exit(0) }
if bytes.isEmpty { fail("invalid_image") }
if #available(macOS 13.0, *) {
    do { emit(try recognize(bytes)) } catch { fail("recognition_failed") }
} else { fail("unsupported_system") }
