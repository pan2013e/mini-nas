// On-demand macOS media agent. The existing keyboard helper is not re-signed.
import AppKit
import Foundation
import CryptoKit
import ImageIO
import UniformTypeIdentifiers

let app=NSApplication.shared
app.setActivationPolicy(.accessory)
let args=CommandLine.arguments
if args.count<2 || (args[1].hasPrefix("-") && args[1] != "--status") {
    if !CGPreflightScreenCaptureAccess(){_ = CGRequestScreenCaptureAccess()}
    exit(0)
}
if args[1]=="--status" {print(CGPreflightScreenCaptureAccess() ? "granted":"pending");exit(0)}
umask(0o077)
signal(SIGPIPE,SIG_IGN)
let testing=args.contains("--test")
let base=URL(fileURLWithPath:args[1],isDirectory:true)
let useMicDriver = !testing && FileManager.default.fileExists(atPath:base.appendingPathComponent("local/virtual-mic").path)
let ipc=base.appendingPathComponent("clip-ipc")
let inbox=ipc.appendingPathComponent("media-in")
let keyData=try Data(contentsOf:base.appendingPathComponent("secrets/clip.key"))
guard keyData.count==32 else{exit(1)}
let key=SymmetricKey(data:keyData)
let fm=FileManager.default
let helper=URL(fileURLWithPath:args[0]).deletingLastPathComponent().appendingPathComponent("rtc")
let board=testing ? NSPasteboard.withUniqueName():NSPasteboard.general
struct Request:Decodable {let op:String,time:Double,session:String?,sdp:String?,image:Data?,prior:Bool?,height:Int?,fps:Int?,channel:String?,change:Int?,text:String?,viewWidth:Int?,viewHeight:Int?}
struct Response:Encodable {var ok:Bool=true;var error:String?;var sdp:String?;var authorized:Bool?;var approved:Bool?;var remember:Bool?;var video:VideoReport?;var decoded:Int?;var signal:Bool?;var inputActive:Bool?;var outputActive:Bool?;var micInUse:Bool?;var speakerMuted:Bool?;var micDefault:Bool?;var change:Int?;var text:String?;var image:Data?;var unchanged:Bool?;var skipped:Bool?}
let speakerGuard=MainActor.assumeIsolated { SpeakerGuard(simulate:testing) }
var encoder:Encoder?
var owner:String?
var deadline=Date()
var pending:String?
var lastActivity=Date()
var alert:NSAlert?
@Sendable func finish(_ id:String,_ response:Response){
    guard let body=try? JSONEncoder().encode(response),
        let sealed=try? AES.GCM.seal(body,using:key,authenticating:Data(("media-out:"+id).utf8)).combined else{return}
    let file=ipc.appendingPathComponent("out/"+id)
    try? sealed.write(to:file,options:.atomic)
    DispatchQueue.main.asyncAfter(deadline:.now()+12){try? fm.removeItem(at:file)}
}
@MainActor func stop(_ error:String){
    if let id=pending{finish(id,Response(ok:false,error:error))}
    pending=nil;owner=nil
    encoder?.stop();encoder=nil
    if let alert=alert{alert.window.orderOut(nil);app.abortModal()}
    alert=nil
    lastActivity=Date()
}
private let imageQueue=DispatchQueue(label:"mini.media.images",qos:.userInitiated)
@MainActor private var convertingImage=false
@MainActor func convertImage(_ data:Data,_ id:String,upload:Bool){
    guard !convertingImage else{finish(id,Response(ok:false,error:"上一张图片仍在处理中。"));return}
    convertingImage=true
    let version=board.changeCount
    imageQueue.async{
        let result=autoreleasepool { DesktopPasteboard.png(data,upload:upload) }
        DispatchQueue.main.async{
            convertingImage=false
            guard version==board.changeCount,let png=result else{
                finish(id,Response(ok:false,error:"剪贴板已改变或图片无法转换。"));return
            }
            if upload {
                finish(id,setImage(png) ? Response():Response(ok:false,error:"无法写入图片。"))
            } else {finish(id,Response(change:version,image:png))}
        }
    }
}
func setImage(_ png:Data)->Bool{
    board.clearContents()
    guard board.setData(png,forType:.png) else{return false}
    if testing { return board.data(forType:.png)==png }
    return true
}
@MainActor func begin(_ sdp:String,id:String,prior:Bool,height:Int,fps:Int){
    guard pending==id else{return}
    var remember=testing && args.contains("--test-trust") && !prior
    if !testing && !prior {
        let dialog=NSAlert()
        dialog.messageText="允许此浏览器接收主屏幕？"
        dialog.informativeText="仅在你刚登录网页桌面时允许。只发送画面。信任 30 天后可跨登录免确认，可在管理中心设置中撤销。"
        dialog.addButton(withTitle:"取消")
        dialog.addButton(withTitle:"本次登录允许")
        dialog.addButton(withTitle:"信任 30 天")
        alert=dialog
        app.activate(ignoringOtherApps:true)
        let choice=dialog.runModal()
        alert=nil
        guard pending==id else{return}
        remember = choice == .alertThirdButtonReturn
        guard remember || choice == .alertSecondButtonReturn else{stop("Mac 未同意此次屏幕传输。");return}
    }
    let remembered=remember
    let video=Encoder()
    encoder=video
    video.onFailure={ [weak video] in
        if video != nil && video===encoder{stop("视频编码或连接失败。")}
    }
    do {
        try video.begin(sdp,helper:helper){answer in
            guard pending==id else{return}
            guard let answer=answer else{stop("无法协商 WebRTC。");return}
            Task { @MainActor in
                do {
                    try await video.capture(test:testing,height:height,fps:fps)
                    guard pending==id else{video.stop();return}
                    deadline=Date().addingTimeInterval(15)
                    pending=nil
                    finish(id,Response(sdp:answer,approved:!prior,remember:remembered))
                }catch{if pending==id{stop("无法启动屏幕采集，请检查录屏权限。")}}
            }
        }
    }catch{stop("无法启动视频组件。")}
}
@MainActor func handle(_ request:Request,id:String){
    lastActivity=Date()
    guard abs(Date().timeIntervalSince1970-request.time)<8 else{return}
    if request.op=="image",let data=request.image{
        convertImage(data,id,upload:true)
        return
    }
    guard let session=request.session,session.count==64 else{return}
    if let height=request.height,![720,1080,1440,2160].contains(height){
        finish(id,Response(ok:false,error:"视频画质无效。"));return
    }
    if let fps=request.fps,![15,30,60].contains(fps){
        finish(id,Response(ok:false,error:"视频帧率无效。"));return
    }
    if ["audioStart","audioAlive","audioStop"].contains(request.op){
        if #available(macOS 14.2,*){AudioLink.handle(request,session,id)}
        else{finish(id,Response(ok:false,error:"声音功能需要 macOS 14.2 或更新版本。"))}
        return
    }
    if request.op=="folder" {
        guard let channel=request.channel,["received","outgoing"].contains(channel) else{finish(id,Response(ok:false));return}
        let path=ipc.appendingPathComponent("files/"+channel)
        let ok=testing || (path.resolvingSymlinksInPath().path==path.path && fm.fileExists(atPath:path.path) && NSWorkspace.shared.open(path))
        finish(id,Response(ok:ok));return
    }
    switch request.op{
    case "clipRead","clipStamp","clipPoll","clipPush":
        if request.op=="clipRead",request.change != board.changeCount,
           let types=board.types,!types.contains(.fileURL),!types.contains(where:{$0.rawValue=="NSFilenamesPboardType"}),
           let type=DesktopPasteboard.imageTypes.first(where:{types.contains($0)}),
           let data=board.data(forType:type) {
            convertImage(data,id,upload:false)
        } else { finish(id,DesktopPasteboard.handle(request,on:board)) }
    case "displayFit":
        let result=DisplayLease.shared.adapt(session,request.viewWidth ?? 0,request.viewHeight ?? 0)
        encoder?.changeVideo(height:nil,fps:nil)
        finish(id,result)
    case "displayRestore":
        DisplayLease.shared.release(session);encoder?.changeVideo(height:nil,fps:nil);finish(id,Response())
    case "speakerHold","speakerRelease":
        speakerGuard.update(session,hold:request.op=="speakerHold")
        finish(id,Response(speakerMuted:speakerGuard.confirmed))
    case "activity":
        if testing { finish(id,Response(inputActive:false,outputActive:false));return }
        if #available(macOS 14.2,*), let state=LocalAudio.streamActivity(virtualInput: useMicDriver ? MicHardware.lookup(MicHardware.micUID) : nil) {
            finish(id,Response(inputActive:state.input,outputActive:state.output))
        } else { finish(id,Response(ok:false)) }
    case "status":finish(id,Response(authorized:testing || CGPreflightScreenCaptureAccess()))
    case "start":
        if #available(macOS 14.2,*), AudioLink.live.values.contains(where:{$0.requestID != nil}){
            finish(id,Response(ok:false,error:"请先完成声音授权。"));return
        }
        guard testing || CGPreflightScreenCaptureAccess() else{
            finish(id,Response(ok:false,error:"请先给 Mini NAS Media 开启屏幕录制权限。",authorized:false));return
        }
        guard owner==nil,let sdp=request.sdp,sdp.utf8.count<65536 else{
            finish(id,Response(ok:false,error:"已有视频会话或请求无效。"));return
        }
        pending=id;owner=session
        deadline=Date().addingTimeInterval(35)
        DispatchQueue.main.async{begin(sdp,id:id,prior:request.prior==true,height:request.height ?? 1080,fps:request.fps ?? 30)}
    case "alive" where owner==session && pending==nil:
        guard let live=encoder else{finish(id,Response(ok:false,error:"视频会话已结束。"));return}
        deadline=Date().addingTimeInterval(12)
        live.report{report in finish(id,Response(video:report))}
        live.changeVideo(height:request.height,fps:request.fps)
    case "stop" where owner==session:
        stop("已取消");finish(id,Response())
    default:finish(id,Response(ok:false,error:"视频会话已结束。"))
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
@MainActor func process(_ url:URL)throws{
    let id=url.lastPathComponent
    guard id.range(of:"^[0-9a-f]{32}$",options:.regularExpression) != nil else{return}
    defer{try? fm.removeItem(at:url)}
    let packet=try ipcData(url,id,12*1024*1024)
    let data=try AES.GCM.open(AES.GCM.SealedBox(combined:packet),using:key,authenticating:Data(("media-in:"+id).utf8))
    let req=try JSONDecoder().decode(Request.self,from:data)
    handle(req,id:id)
}
@MainActor func consume(){
    autoreleasepool {
        for file in (try? fm.contentsOfDirectory(at:inbox,includingPropertiesForKeys:nil)) ?? [] {try? process(file)}
    }
}
if !testing {
    MainActor.assumeIsolated{DisplayLease.shared.recover()}
    if #available(macOS 14.2,*),useMicDriver { MicRoute.recover() }
}
let fd=open(inbox.path,O_EVTONLY)
guard fd>=0 else{exit(1)}
let source=DispatchSource.makeFileSystemObjectSource(fileDescriptor:fd,eventMask:.write,queue:.main)
source.setEventHandler{MainActor.assumeIsolated { consume() }}
source.resume()
let timer=Timer(timeInterval:1,repeats:true){_ in MainActor.assumeIsolated {
    DisplayLease.shared.tick()
    speakerGuard.tick()
    if owner != nil && Date()>deadline{stop("等待确认超时。")}
    if #available(macOS 14.2,*){
        for a in Array(AudioLink.live.values) where Date()>a.expires {a.stop("声音连接超时。")}
        if !AudioLink.live.isEmpty{return}
    }
    if !testing && owner==nil && !speakerGuard.active && !DisplayLease.shared.active && Date().timeIntervalSince(lastActivity)>8{exit(0)} }
}
RunLoop.main.add(timer,forMode:.common)
RunLoop.main.add(timer,forMode:.modalPanel)
signal(SIGTERM,SIG_IGN)
let shutdown=DispatchSource.makeSignalSource(signal:SIGTERM,queue:.main)
shutdown.setEventHandler{
    MainActor.assumeIsolated {
        if #available(macOS 14.2,*){for a in Array(AudioLink.live.values){a.stop()}}
        DisplayLease.shared.release()
        stop("助手已关闭。");exit(0)
    }
}
shutdown.resume()
MainActor.assumeIsolated {consume()}
app.run()
