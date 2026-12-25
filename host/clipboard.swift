// A request-driven, text-only bridge. No network listener, clipboard watcher,
// background reads or shell commands. The staging mode uses a private pasteboard.
import AppKit
import CryptoKit
import Foundation
import Dispatch

struct Request: Decodable {
    let op: String
    let time: Double
    let text: String?
    let change: Int?
}
struct Response: Encodable {
    var text: String? = nil
    var change: Int? = nil
    var error: String? = nil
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
func perform(_ req:Request) -> Response {
    guard abs(Date().timeIntervalSince1970-req.time)<5 else {return Response(error:"操作已过期，请重试。")}
    switch req.op {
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
func process(_ url:URL) throws {
    let id=url.lastPathComponent
    guard id.range(of:"^[0-9a-f]{32}$",options:.regularExpression) != nil else {return}
    let meta=try url.resourceValues(forKeys:[.fileSizeKey,.isRegularFileKey,.isSymbolicLinkKey])
    guard meta.isRegularFile == true, meta.isSymbolicLink != true, let size=meta.fileSize, size<140000 else {return}
    let packet=try Data(contentsOf:url)
    try fm.removeItem(at:url)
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
