import Foundation

// Test-only writer: hold a coordinated write on a synthetic temporary file.
let file = URL(fileURLWithPath: CommandLine.arguments[1])
let marker = URL(fileURLWithPath: CommandLine.arguments[2])
var error: NSError?
NSFileCoordinator().coordinate(writingItemAt: file, options: [], error: &error) { _ in
    try! Data("locked".utf8).write(to: marker)
    Thread.sleep(forTimeInterval: 30)
}
if error != nil { exit(1) }
