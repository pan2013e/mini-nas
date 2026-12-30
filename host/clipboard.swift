// A request-driven, input and text bridge. No network listener, clipboard watcher,
// background reads or shell commands. The staging mode uses a private pasteboard.
import AppKit
import CryptoKit
import Foundation
import Dispatch
import Carbon.HIToolbox
import CoreGraphics
import ApplicationServices

struct Request: Decodable {
    let op: String
    let time: Double
    let dx: Int?
    let dy: Int?
    let text: String?
    let change: Int?
}
struct TouchDisplay: Encodable {
    let id: UInt32
    let width: Int
    let height: Int
}
// A long-lived agent can retain an obsolete NSScreen.touchCapabilities value
// across reconnects. Match the live Screen Sharing digitizer and display.
func touchDisplay() -> TouchDisplay? {
  guard #available(macOS 27.3, *), !testing, inputEnabled else{return nil}
  let d=CGMainDisplayID()
  var count: UInt32 = 0
  guard CGGetActiveDisplayList(0,nil,&count) == .success, count==1,
        CGDisplayIsOnline(d) != 0, CGDisplayIsInMirrorSet(d)==0 else{return nil}
  let p=Process(), output=Pipe()
  p.executableURL=URL(fileURLWithPath:"/usr/bin/hidutil")
  p.arguments=["list","--ndjson","--matching",#"{"PrimaryUsagePage":13,"PrimaryUsage":4,"VendorID":1452,"ProductID":34304}"#]
  p.standardOutput=output
  p.standardError=FileHandle.nullDevice
  do {try p.run()}catch{return nil}
  let deadline=ProcessInfo.processInfo.systemUptime+0.4
  while p.isRunning && ProcessInfo.processInfo.systemUptime<deadline {Thread.sleep(forTimeInterval:0.004)}
  if p.isRunning {p.terminate();return nil}
  let result=output.fileHandleForReading.readDataToEndOfFile()
  p.waitUntilExit()
  guard p.terminationStatus==0,let item=try? JSONSerialization.jsonObject(with:result) as? [String:Any],
        item["type"] as? String=="service",item["Product"] as? String=="V-Virtual Touch Display \(d)" else{return nil}
  guard d==CGMainDisplayID(),let mode=CGDisplayCopyDisplayMode(d) else{return nil}
  return TouchDisplay(id:d,width:mode.width,height:mode.height)
}
struct Response: Encodable {
    var text: String? = nil
    var change: Int? = nil
    var error: String? = nil
    var cursor: String? = nil
    var authorized: Bool? = nil
    var pixelScroll: Bool? = nil
    var chinese: Bool? = nil
    var touch: TouchDisplay? = nil
}
enum BridgeError: Error { case invalid }

let base = URL(fileURLWithPath: CommandLine.arguments[1], isDirectory:true)
let root = base.appendingPathComponent("clip-ipc", isDirectory:true)
let inbox = root.appendingPathComponent("in", isDirectory:true)
let outbox = root.appendingPathComponent("out", isDirectory:true)
let keyData = try Data(contentsOf:base.appendingPathComponent("secrets/clip.key"))
guard keyData.count == 32 else { exit(2) }
let key = SymmetricKey(data:keyData)
let testing = CommandLine.arguments.contains("--test")
let pasteboard = testing ? NSPasteboard.withUniqueName() : NSPasteboard.general
let limit=65536
let fm=FileManager.default
umask(0o077)
// A language hint is queried only on user input. Never inspect field contents.
let inputEnabled = CommandLine.arguments.contains("--text-input")
func chineseLayout() -> Bool {
    guard let source = TISCopyCurrentKeyboardInputSource()?.takeRetainedValue() else { return false }
    if let prop = TISGetInputSourceProperty(source,kTISPropertyInputSourceLanguages) {
        let langs = Unmanaged<CFArray>.fromOpaque(prop).takeUnretainedValue() as NSArray
        if let first = langs.firstObject as? String, first.lowercased().hasPrefix("zh") { return true }
    }
    if let prop = TISGetInputSourceProperty(source,kTISPropertyInputModeID) {
        let mode = (Unmanaged<CFString>.fromOpaque(prop).takeUnretainedValue() as String).lowercased()
        return ["pinyin","shuangpin","scim","tcim","zhuyin","wubi"].contains(where:mode.contains)
    }
    return false
}
func insertText(_ value:String) -> Bool {
    // No raw key codes, shortcuts or commands can be supplied by the caller.
    // A single event carries at most 20 UTF-16 units, split on scalar boundaries.
    var chunks = [[UniChar]]()
    var units = [UniChar]()
    for scalar in value.unicodeScalars {
        let next = Array(String(scalar).utf16)
        if units.count + next.count > 20 { chunks.append(units); units=[] }
        units.append(contentsOf:next)
    }
    if !units.isEmpty { chunks.append(units) }
    for piece in chunks {
        guard let press = CGEvent(keyboardEventSource:nil,virtualKey:0,keyDown:true),
              let lift = CGEvent(keyboardEventSource:nil,virtualKey:0,keyDown:false) else { return false }
        for e in [press,lift] {
            e.flags=[]
            e.keyboardSetUnicodeString(stringLength:piece.count,unicodeString:piece)
            if testing {
                var received=[UniChar](repeating:0,count:32)
                var actual = 0
                e.keyboardGetUnicodeString(maxStringLength:32,actualStringLength:&actual,unicodeString:&received)
                guard Array(received.prefix(actual))==piece else {return false}
            } else {
                e.post(tap:.cghidEventTap)
            }
        }
    }
    return true
}

let prompt = base.appendingPathComponent("bin/request-input-access")
if inputEnabled && !testing && fm.fileExists(atPath:prompt.path) {
    try? fm.removeItem(at:prompt)
    if !CGPreflightPostEventAccess() { _ = CGRequestPostEventAccess() }
}
// Only send a CSS shape identifier; never transmit cursor pixels or screen data.
func shape(_ cursor:NSCursor) -> [UInt8]? {
    guard let image=cursor.image.cgImage(forProposedRect:nil,context:nil,hints:nil) else {return nil}
    let side=24
    var bytes=[UInt8](repeating:0,count:side*side*4)
    let ok=bytes.withUnsafeMutableBytes { raw -> Bool in
        guard let ctx=CGContext(data:raw.baseAddress,width:side,height:side,bitsPerComponent:8,bytesPerRow:side*4,space:CGColorSpaceCreateDeviceRGB(),bitmapInfo:CGImageAlphaInfo.premultipliedLast.rawValue) else {return false}
        ctx.interpolationQuality = .high
        ctx.draw(image,in:CGRect(x:0,y:0,width:side,height:side))
        return true
    }
    return ok ? bytes : nil
}
let references:[(String,[UInt8])] = {
    var candidates:[(String,NSCursor)]=[("default",.arrow),("text",.iBeam),("pointer",.pointingHand),("grab",.openHand),("grabbing",.closedHand),("crosshair",.crosshair),("not-allowed",.operationNotAllowed),("copy",.dragCopy),("alias",.dragLink)]
    if #available(macOS 15.0, *) {
        candidates += [("ew-resize",.columnResize),("ns-resize",.rowResize)]
    }
    return candidates.compactMap { label,ref in
        guard let bytes=shape(ref) else {return nil}
        return (label,bytes)
    }
}()
// On systems without a global cursor image, use only the control role at
// the system pointer. Do not query labels, values, selections or window names.
func roleCursor() -> String? {
    guard inputEnabled, !testing, AXIsProcessTrusted(), let pos = CGEvent(source:nil)?.location else {return nil}
    let system = AXUIElementCreateSystemWide()
    AXUIElementSetMessagingTimeout(system,0.035)
    var item: AXUIElement?
    guard AXUIElementCopyElementAtPosition(system,Float(pos.x),Float(pos.y),&item) == .success,
          let control=item else {return nil}
    AXUIElementSetMessagingTimeout(control,0.035)
    var value:CFTypeRef?
    guard AXUIElementCopyAttributeValue(control,kAXRoleAttribute as CFString,&value) == .success else {return nil}
    switch value as? String {
    case "AXTextField", "AXTextArea", "AXComboBox", "AXSearchField": return "text"
    case "AXLink","AXButton","AXCheckBox","AXRadioButton","AXPopUpButton": return "pointer"
    case "AXSlider","AXScrollBar": return "grab"
    default: return nil
    }
}
func cursorHint() -> String? {
    guard let current=NSCursor.currentSystem,let bytes=shape(current) else {return roleCursor()}
    var best=Int.max
    var result:String?=nil
    for (name,ref) in references {
        var error=0
        for i in bytes.indices {error += abs(Int(ref[i])-Int(bytes[i]))}
        if error<best {best=error;result=name}
    }
    return best<bytes.count*17 ? result : roleCursor()
}

func perform(_ req:Request) -> Response {
    guard abs(Date().timeIntervalSince1970-req.time)<5 else {return Response(error:"操作已过期，请重试。")}
    switch req.op {
    case "cursor":
        return Response(cursor:cursorHint())
    case "inputStatus":
        return Response(authorized:inputEnabled && (testing || CGPreflightPostEventAccess()), pixelScroll:inputEnabled, chinese:chineseLayout(), touch:touchDisplay())
    case "scroll":
        // No raw event types, targets or button state can be specified.
        guard inputEnabled, testing || CGPreflightPostEventAccess(),
              abs(Date().timeIntervalSince1970-req.time)<0.25,
              let dx=req.dx,let dy=req.dy,(-512...512).contains(dx),(-512...512).contains(dy),
              let event=CGEvent(scrollWheelEvent2Source:nil,units:.pixel,wheelCount:2,
                                wheel1:Int32(dy),wheel2:Int32(dx),wheel3:0)
        else { return Response(authorized:false) }
        if !testing {event.post(tap:.cghidEventTap)}
        return Response(authorized:true)
    case "type", "punctuation":
        let zh = req.op == "punctuation"
        if zh && !chineseLayout() { return Response(chinese:false) }
        guard inputEnabled && (testing || CGPreflightPostEventAccess()) else {
            return Response(authorized:false, chinese:zh)
        }
        guard let value=req.text, !value.isEmpty, value.utf8.count<=4096,
              !value.unicodeScalars.contains(where:{$0.value < 32 || (127...159).contains($0.value) || (0xf700...0xf8ff).contains($0.value) || $0.value == 0x2028 || $0.value == 0x2029})
        else {return Response(error:"直接输入仅支持单行普通文本。")}
        guard insertText(value) else {return Response(error:"系统未能发送文本，请检查输入位置。")}
        return Response(authorized:true, chinese:zh)
    case "stamp":
        return Response(change:pasteboard.changeCount)
    case "write":
        guard let value=req.text, !value.isEmpty, value.utf8.count<=limit else {return Response(error:"仅支持 64 KiB 以内的非空文本。")}
        pasteboard.clearContents()
        if !pasteboard.setString(value, forType:.string){return Response(error:"无法写入 Mac 剪贴板。")}
        return Response(change:pasteboard.changeCount)
    case "read":
        if let prior=req.change, prior==pasteboard.changeCount {return Response(error:"未检测到新复制的文本。请先在 Mac 内复制，再点读取。")}
        guard let value=pasteboard.string(forType:.string), !value.isEmpty else {return Response(error:"Mac 剪贴板没有可读取的文本。")}
        guard value.utf8.count<=limit else {return Response(error:"文本超过 64 KiB。")}
        return Response(text:value)
    default: return Response(error:"不支持此操作。")
    }
}
private var seenRequests=[String:TimeInterval]()
private func ipcData(_ url:URL,_ id:String,_ limit:Int)throws->Data{
    let now=ProcessInfo.processInfo.systemUptime
    seenRequests=seenRequests.filter{now-$0.value<16}
    guard seenRequests[id]==nil,seenRequests.count<4096 else{throw CocoaError(.fileReadCorruptFile)}
    let raw=open(url.path,O_RDONLY|O_NONBLOCK|O_NOFOLLOW|O_CLOEXEC)
    guard raw>=0 else{throw CocoaError(.fileReadUnknown)}
    let handle=FileHandle(fileDescriptor:raw,closeOnDealloc:true)
    defer{try? handle.close()}
    var st=stat()
    guard fstat(raw,&st)==0, (st.st_mode & S_IFMT)==S_IFREG,st.st_nlink==1,
        st.st_size>0,st.st_size<limit,let data=try handle.read(upToCount:limit),
        data.count==st.st_size else{throw CocoaError(.fileReadCorruptFile)}
    seenRequests[id]=now
    return data
}
func process(_ url:URL) throws {
    let id=url.lastPathComponent
    guard id.range(of:"^[0-9a-f]{32}$",options:.regularExpression) != nil else {return}
    defer{try? fm.removeItem(at:url)}
    let packet=try ipcData(url,id,140000)
    let data=try AES.GCM.open(AES.GCM.SealedBox(combined:packet),using:key,authenticating:Data(("in:"+id).utf8))
    let request=try JSONDecoder().decode(Request.self,from:data)
    let response=try JSONEncoder().encode(perform(request))
    let out=try AES.GCM.seal(response,using:key,authenticating:Data(("out:"+id).utf8))
    guard let sealed=out.combined else {throw BridgeError.invalid}
    let reply=outbox.appendingPathComponent(id)
    try sealed.write(to:reply,options:.atomic)
    DispatchQueue.main.asyncAfter(deadline:.now()+10){try? fm.removeItem(at:reply)}
}
func consume(){
    autoreleasepool {
        guard let urls=try? fm.contentsOfDirectory(at:inbox,includingPropertiesForKeys:nil) else {return}
        for url in urls {try? process(url)}
    }
}
let fd=open(inbox.path,O_EVTONLY)
guard fd>=0 else {exit(3)}
let source=DispatchSource.makeFileSystemObjectSource(fileDescriptor:fd,eventMask:[.write,.rename],queue:.main)
source.setEventHandler(handler:consume)
source.resume()
consume()
RunLoop.main.run()
