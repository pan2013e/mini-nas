import AppKit
import CoreGraphics
import Foundation

// Only an explicitly pinned, non-built-in, unmirrored main display can be
// adapted. Keep its refresh rate, aspect ratio and HiDPI class.
@MainActor final class DisplayLease {
  static let shared = DisplayLease()
  private var token: String?
  private var display: CGDirectDisplayID = 0
  private var original: CGDisplayMode?
  private var last: Int32?
  private var until: TimeInterval = 0
  var active: Bool { token != nil }

  static func identity(_ d: CGDirectDisplayID) -> String? {
    guard CGDisplayIsBuiltin(d) == 0, CGDisplayIsInMirrorSet(d) == 0, CGDisplayIsOnline(d) != 0,
      let uuid = CGDisplayCreateUUIDFromDisplayID(d)?.takeRetainedValue()
    else { return nil }
    return CFUUIDCreateString(nil, uuid) as String
  }
  private var recovery:URL { base.appendingPathComponent("bin/display-restore.json") }
  func recover(){
    guard !testing,let data=try? Data(contentsOf:recovery),
      let ids=try? JSONDecoder().decode([String:String].self,from:data),
      let uid=ids["display"],uid==pin else{return}
    let d=CGMainDisplayID()
    guard Self.identity(d)==uid,let mode=CGDisplayCopyDisplayMode(d) else{return}
    if String(mode.ioDisplayModeID)==ids["applied"] {
      guard let modes=CGDisplayCopyAllDisplayModes(d,[kCGDisplayShowDuplicateLowResolutionModes:true] as CFDictionary) as? [CGDisplayMode],
        let old=modes.first(where:{String($0.ioDisplayModeID)==ids["original"]}),
        CGDisplaySetDisplayMode(d,old,nil) == .success else{return}
    }
    try? FileManager.default.removeItem(at:recovery)
  }
  func release(_ session: String? = nil) {
    guard token != nil, session == nil || session == token else { return }
    defer {
      token = nil
      original = nil
      last = nil
    }
    guard !testing, let mode = original, let current = CGDisplayCopyDisplayMode(display),
      current.ioDisplayModeID == last, mode.ioDisplayModeID != last,
      Self.identity(display) == pin
    else { return }
    if CGDisplaySetDisplayMode(display, mode, nil) == .success {try? FileManager.default.removeItem(at:recovery)}
  }
  private var pin: String? {
    try? String(contentsOf: base.appendingPathComponent("local/adaptive-display"), encoding: .utf8)
      .trimmingCharacters(in: .whitespacesAndNewlines)
  }
  func tick() { if active && ProcessInfo.processInfo.systemUptime > until { release() } }
  func adapt(_ session: String, _ width: Int, _ height: Int) -> Response {
    guard token == nil || session == token else {
      return Response(ok: false, error: "另一台设备正在调整显示器。")
    }
    let d = CGMainDisplayID()
    guard width >= 200, height >= 160, width <= 16384, height <= 16384,
      let current = CGDisplayCopyDisplayMode(d), let uid = Self.identity(d), testing || pin == uid,
      let modes = CGDisplayCopyAllDisplayModes(
        d, [kCGDisplayShowDuplicateLowResolutionModes: true] as CFDictionary) as? [CGDisplayMode]
    else { return Response(ok: false, error: "没有可用的已指定虚拟主屏幕。") }
    if active && (display != d || (!testing && current.ioDisplayModeID != last)) {
      release()
      return Response(ok: false, error: "检测到本地显示设置已改变，已停止自适应。")
    }
    let baseline = original ?? current
    let scale = Double(baseline.pixelWidth) / Double(baseline.width)
    let ratio = Double(baseline.width) / Double(baseline.height)
    let target = max(960, min(1920, min(Double(width), Double(height) * ratio)))
    let allowed = modes.filter { m in
      m.isUsableForDesktopGUI() && m.width >= 960 && m.width <= 1920 && m.pixelWidth <= 3840
        && m.pixelHeight <= 2160 && abs(m.refreshRate - baseline.refreshRate) < 0.2
        && abs(Double(m.pixelWidth) / Double(m.width) - scale) < 0.01
        && abs(Double(m.width) / Double(m.height) - ratio) < 0.01
    }
    guard
      let best = allowed.min(by: { abs(Double($0.width) - target) < abs(Double($1.width) - target) }
      )
    else {
      return Response(ok: false, error: "虚拟屏幕没有合适的显示模式。")
    }
    if token == nil {
      original = current
      display = d
    }
    token = session
    until = ProcessInfo.processInfo.systemUptime + 20
    if !testing && current.ioDisplayModeID != best.ioDisplayModeID {
      let ids=["display":uid,"applied":String(best.ioDisplayModeID),"original":String(baseline.ioDisplayModeID)]
      do {try JSONEncoder().encode(ids).write(to:recovery,options:.atomic)}
      catch {release();return Response(ok:false,error:"无法保存原显示模式。")}
      guard CGDisplaySetDisplayMode(d, best, nil) == .success else {
        release()
        return Response(ok: false, error: "系统无法应用显示模式。")
      }
    }
    last = best.ioDisplayModeID
    return Response(
      text: "虚拟屏幕 " + String(best.width) + " × " + String(best.height) + " · "
        + String(best.pixelWidth) + " × " + String(best.pixelHeight) + " px")
  }
}
