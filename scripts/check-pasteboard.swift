// Private pasteboard fixtures only. No access to NSPasteboard.general.
import AppKit
import Foundation

struct Request {
  let op: String
  var change: Int?
  var text: String?
}
struct Response {
  var ok = true
  var error: String?
  var change: Int?
  var text: String?
  var image: Data?
  var unchanged: Bool?
  var skipped: Bool?
}
@main struct PasteboardTests {
  static func main() {
    let board = NSPasteboard.withUniqueName()
    defer { board.releaseGlobally() }
    func read(_ op: String, _ change: Int? = nil, _ text: String? = nil) -> Response {
      DesktopPasteboard.handle(Request(op: op, change: change, text: text), on: board)
    }
    func put(_ type: NSPasteboard.PasteboardType, _ bytes: Data) {
      board.clearContents()
      precondition(board.setData(bytes, forType: type))
    }
    let frame = NSBitmapImageRep(
      bitmapDataPlanes: nil, pixelsWide: 120, pixelsHigh: 80, bitsPerSample: 8, samplesPerPixel: 4,
      hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0)!
    frame.setColor(NSColor(deviceRed:1,green:0.5,blue:0,alpha:1), atX: 8, y: 4)
    let before = board.changeCount
    for type in [NSBitmapImageRep.FileType.png, .tiff, .jpeg] {
      let identifier: NSPasteboard.PasteboardType =
        type == .tiff ? .tiff : (type == .png ? .png : .init("public.jpeg"))
      put(identifier, frame.representation(using: type, properties: [:])!)
      precondition(read("clipPoll", before).skipped == true)
      let png = read("clipRead").image!
      precondition(png.prefix(4) == Data([137, 80, 78, 71]))
      let decoded = NSBitmapImageRep(data: png)!
      precondition(decoded.pixelsWide == 120 && decoded.pixelsHigh == 80)
    }
    put(.fileURL, Data("file:///not-a-file".utf8))
    precondition(read("clipPoll", before).skipped == true && !read("clipRead").ok)
    put(.png, Data("malformed".utf8))
    precondition(!read("clipRead").ok)
    board.clearContents()
    board.setString("private example", forType: .string)
    board.setData(Data(), forType: .init("org.nspasteboard.ConcealedType"))
    precondition(read("clipPoll", before).skipped == true)
    board.clearContents()
    let mark = board.changeCount
    precondition(read("clipPush", mark, "中文 ✅").ok)
    precondition(read("clipPoll", mark).text == "中文 ✅")
    precondition(!read("clipPush", mark, "stale").ok)
    precondition(!read("clipPush", board.changeCount, String(repeating: "a", count: 65537)).ok)
    precondition(read("clipRead", board.changeCount).unchanged == true)
    print(
      "Private PNG, TIFF, JPEG, file, malformed image, concealed text and version checks passed")
  }
}
