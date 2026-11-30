import AppKit
import Foundation

let output = CommandLine.arguments[1]
let image = NSImage(size: NSSize(width: 1400, height: 500))
image.lockFocus()
NSColor.white.setFill()
NSRect(x: 0, y: 0, width: 1400, height: 500).fill()
let attributes: [NSAttributedString.Key: Any] = [.font: NSFont.systemFont(ofSize: 60), .foregroundColor: NSColor.black]
("PITH ORIGINAL 2026" as NSString).draw(at: NSPoint(x: 60, y: 300), withAttributes: attributes)
("碧玉桥项目记录" as NSString).draw(at: NSPoint(x: 60, y: 180), withAttributes: attributes)
image.unlockFocus()
let bitmap = NSBitmapImageRep(data: image.tiffRepresentation!)!
try bitmap.representation(using: .png, properties: [:])!.write(to: URL(fileURLWithPath: output + ".png"))
try bitmap.representation(using: .jpeg, properties: [.compressionFactor: 0.95])!.write(to: URL(fileURLWithPath: output + ".jpg"))
