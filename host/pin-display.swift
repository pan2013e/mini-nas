import AppKit
import CoreGraphics
import Foundation

// This does not change the display. Run only after confirming the intended
// virtual display is the unmirrored main screen.
let d = CGMainDisplayID()
guard CGDisplayIsBuiltin(d) == 0, CGDisplayIsInMirrorSet(d) == 0,
  let screen = NSScreen.screens.first(where: {
    ($0.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? NSNumber)?.uint32Value == d
  }),
  let uuid = CGDisplayCreateUUIDFromDisplayID(d)?.takeRetainedValue()
else { exit(1) }
if CommandLine.arguments.count == 2 && CommandLine.arguments[1] == "--name-only" {
  guard let identity = try? String(contentsOfFile:"local/adaptive-display",encoding:.utf8),
        identity.trimmingCharacters(in:.whitespacesAndNewlines) == CFUUIDCreateString(nil,uuid) as String else {exit(1)}
  print(screen.localizedName)
} else if CommandLine.arguments.count == 2 && CommandLine.arguments[1] == screen.localizedName {
  let path = URL(fileURLWithPath: "local/adaptive-display")
  try (CFUUIDCreateString(nil, uuid) as String).write(to: path, atomically: true, encoding: .utf8)
  print("已绑定主屏幕", screen.localizedName)
} else {
  print("请核对当前虚拟主屏幕，再将名称作为参数传入。", screen.localizedName)
  exit(1)
}
