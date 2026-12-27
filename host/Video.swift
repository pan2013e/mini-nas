import Foundation
import ScreenCaptureKit
import VideoToolbox
import CoreMedia
import CoreGraphics

struct VideoReport:Encodable {
    let sourceWidth:Int
    let sourceHeight:Int
    let encoderP95:Double?
    let merged:Int
    let peak:Int
    let targetKbps:Int
    let estimateKbps:Int?
}
enum MediaError: Error { case failed }
final class Encoder: NSObject, SCStreamOutput, SCStreamDelegate {
    let queue = DispatchQueue(label:"mini.video.frames",qos:.userInteractive)
    let process=Process()
    let input=Pipe(), output=Pipe()
    var stream:SCStream?
    var encoder:VTCompressionSession?
    var force=true, active=true
    private var connected=false
    // All access on queue. Only unencoded frames can be coalesced. Never
    // throw away reference frames after passing them to VideoToolbox.
    private var inFlight=0
    private var peak=0
    private var waiting=false
    private var merged=0
    private var latencies=[Double]()
    private var lastKey=0.0
    private var refreshPending=false
    private var stillSource=false
    // Resolution changes replace the encoder on the serial frame queue.
    // Capture stays at the source resolution (bounded to UHD) for instant promotion
    // and a new key frame even when the desktop itself has stopped moving.
    private var sourceSize=(0,0)
    private var transfer:VTPixelTransferSession?
    private var pool:CVPixelBufferPool?
    private var estimate:Int?
    private var lastPressure=0.0
    private var rate=6_000_000
    private var minimumRate=1_500_000
    private var maximumRate=9_000_000
    private var requestedHeight=0
    private var requestedFPS=30
    private var sessionMaxFPS=0
    private var captureFPS=30
    private var displayID:CGDirectDisplayID?
    private var captureSize=(0,0)
    private var changingFPS=false
    private var synthetic=false
    var count:Int64=0
    var size=(0,0)
    private let writer=NSLock()
    var line=Data()
    var answer:((String?) -> Void)?
    var onFailure:(()->Void)?
    var testTimer:DispatchSourceTimer?

    func begin(_ sdp:String, helper:URL, result:@escaping (String?)->Void) throws {
        answer=result
        process.executableURL=helper
        process.standardInput=input
        process.standardOutput=output
        process.standardError=FileHandle.nullDevice
        process.terminationHandler={ [weak self] _ in DispatchQueue.main.async {self?.onFailure?()} }
        output.fileHandleForReading.readabilityHandler={ [weak self] f in
            let chunk=f.availableData
            if chunk.isEmpty {f.readabilityHandler=nil;return}
            DispatchQueue.main.async {self?.received(chunk)}
        }
        try process.run()
        try write(Data(sdp.utf8))
    }
    func received(_ data:Data){
        line.append(data)
        if line.count>131072 {onFailure?();return}
        while let end=line.firstIndex(of:10) {
            let packet=Data(line[..<end]);line.removeSubrange(...end)
            if let reply=answer {
                answer=nil
                let msg=try? JSONDecoder().decode([String:String].self,from:packet)
                reply(msg?["sdp"])
            } else if let cmd=String(data:packet,encoding:.utf8){
                queue.async { [weak self] in
                    guard let self=self else{return}
                    if cmd=="C"{
                        self.connected=true
                        self.requestKey()
                    } else if cmd=="K" {self.requestKey()}
                    if cmd.hasPrefix("B "){
                        let feedback=cmd.split(separator:" ").dropFirst().compactMap{Int($0)}
                        if feedback.count==2 {
                            self.estimate=feedback[0]
                            if feedback[1]>0,let vt=self.encoder {
                                self.lastPressure=ProcessInfo.processInfo.systemUptime
                                let target=max(self.minimumRate,min(self.rate,feedback[1]))
                                if target<self.rate*9/10{
                                    self.rate=target
                                    VTSessionSetProperty(vt,key:kVTCompressionPropertyKey_AverageBitRate,value:target as CFNumber)
                                }
                            }
                        }
                    }
                    if cmd.hasPrefix("L "),let loss=Int(cmd.dropFirst(2)),let vt=self.encoder {
                        if loss>10 {self.rate=max(self.minimumRate,self.rate*3/4)}
                        else if loss<3 && ProcessInfo.processInfo.systemUptime-self.lastPressure>2 {self.rate=min(self.maximumRate,self.rate+self.maximumRate/40)}
                        VTSessionSetProperty(vt,key:kVTCompressionPropertyKey_AverageBitRate,value:self.rate as CFNumber)
                    }
                }
            }
        }
    }
    private func requestKey(){
        guard active,connected,!refreshPending else{return}
        let wait=0.25-(ProcessInfo.processInfo.systemUptime-lastKey)
        if wait>0{
            refreshPending=true
            queue.asyncAfter(deadline:.now()+wait){[weak self] in
                guard let self=self else{return}
                self.refreshPending=false
                if ProcessInfo.processInfo.systemUptime-self.lastKey>=0.24{self.requestKey()}
            }
            return
        }
        force=true
        if let latest=lastFrame {encode(latest)}
    }
    func report(_ done:@escaping (VideoReport)->Void){
        queue.async { [self] in
            let sorted=latencies.sorted()
            let p95=sorted.isEmpty ? nil:sorted[(sorted.count-1)*95/100]
            let result=VideoReport(sourceWidth:sourceSize.0,sourceHeight:sourceSize.1,encoderP95:p95,merged:merged,peak:peak,targetKbps:rate/1000,estimateKbps:estimate.map{$0/1000})
            latencies.removeAll(keepingCapacity:true);merged=0;peak=inFlight
            done(result)
        }
    }
    func write(_ data:Data)throws {
        var n=UInt32(data.count).bigEndian
        var block=Data(bytes:&n,count:4)
        block.append(data)
        writer.lock();defer{writer.unlock()}
        try input.fileHandleForWriting.write(contentsOf:block)
    }
    private func fit(_ width:Int,_ height:Int,limit:Int)->(Int,Int){
        let scale=min(1.0,Double(limit)/Double(height),Double(limit)*16/9/Double(width))
        return (Int((Double(width)*scale/2).rounded())*2,Int((Double(height)*scale/2).rounded())*2)
    }
    private func configure(height limit:Int,fps:Int)throws {
        guard [15,30,60].contains(fps),[720,1080,1440,2160].contains(limit),sourceSize.0>0,sourceSize.1>0 else { throw MediaError.failed }
        let (width,height)=fit(sourceSize.0,sourceSize.1,limit:limit)
        if size == (width,height) && (pool == nil) == (sourceSize == (width,height)) && fps==requestedFPS {requestedHeight=limit;return}
        let base:(Int,Int,Int)
        switch height {
        case ...720: base=(750_000,2_500_000,4_000_000)
        case ...1080: base=(1_500_000,6_000_000,9_000_000)
        case ...1440: base=(3_000_000,12_000_000,16_000_000)
        default:
            let pixels=width*height
            base=(min(5_000_000,pixels*3/4),min(21_000_000,pixels*3),min(26_000_000,pixels*4))
        }
        // Preserve detail during motion without doubling the rate for 60 fps.
        let percent = fps == 60 ? 150 : (fps == 15 ? 75 : 100)
        let rates=(base.0*percent/100,min(30_000_000,base.1*percent/100),min(32_000_000,base.2*percent/100))
        // A new session emits a large IDR. When shedding load, change cadence
        // in place instead. Rebuild only for a new resolution, higher codec
        // requirements or if VideoToolbox rejects runtime settings.
        if size == (width,height), (pool == nil) == (sourceSize == (width,height)), fps<=sessionMaxFPS, let vt=encoder {
            let congested=ProcessInfo.processInfo.systemUptime-lastPressure<3
            let next=congested ? max(rates.0,min(rate,rates.1)):rates.1
            let update:[CFString:Any]=[
                kVTCompressionPropertyKey_ExpectedFrameRate:fps,
                kVTCompressionPropertyKey_MaxKeyFrameInterval:fps*4,
                kVTCompressionPropertyKey_AverageBitRate:next]
            if VTSessionSetProperties(vt,propertyDictionary:update as CFDictionary)==noErr {
                (minimumRate,rate,maximumRate)=(rates.0,next,rates.2)
                requestedFPS=fps
                requestedHeight=limit
                return
            }
        }
        var newPool:CVPixelBufferPool?
        if sourceSize != (width,height){
            if transfer==nil {
                guard VTPixelTransferSessionCreate(allocator:nil,pixelTransferSessionOut:&transfer)==noErr else{throw MediaError.failed}
            }
            let attributes:[CFString:Any]=[
                kCVPixelBufferWidthKey:width,kCVPixelBufferHeightKey:height,
                kCVPixelBufferPixelFormatTypeKey:kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange,
                kCVPixelBufferIOSurfacePropertiesKey:[:] as [String:String]]
            guard CVPixelBufferPoolCreate(nil,nil,attributes as CFDictionary,&newPool)==kCVReturnSuccess else{throw MediaError.failed}
        }
        var session:VTCompressionSession?
        let spec=[kVTVideoEncoderSpecification_EnableHardwareAcceleratedVideoEncoder:true] as CFDictionary
        let ret=VTCompressionSessionCreate(allocator:nil,width:Int32(width),height:Int32(height),codecType:kCMVideoCodecType_H264,encoderSpecification:spec,imageBufferAttributes:nil,compressedDataAllocator:nil,outputCallback:nil,refcon:nil,compressionSessionOut:&session)
        guard ret==noErr,let vt=session else {throw MediaError.failed}
        let properties:[CFString:Any]=[
          kVTCompressionPropertyKey_RealTime:true,
          kVTCompressionPropertyKey_AllowFrameReordering:false,
          kVTCompressionPropertyKey_ProfileLevel:kVTProfileLevel_H264_Baseline_AutoLevel,
          kVTCompressionPropertyKey_AverageBitRate:rates.1,
          kVTCompressionPropertyKey_ExpectedFrameRate:fps,
          kVTCompressionPropertyKey_MaxKeyFrameInterval:fps*4,
          kVTCompressionPropertyKey_MaxKeyFrameIntervalDuration:4.0]
        guard VTSessionSetProperties(vt,propertyDictionary:properties as CFDictionary)==noErr,
            VTCompressionSessionPrepareToEncodeFrames(vt)==noErr else{VTCompressionSessionInvalidate(vt);throw MediaError.failed}
        if let old=encoder{
            VTCompressionSessionCompleteFrames(old,untilPresentationTimeStamp:.invalid)
            VTCompressionSessionInvalidate(old)
        }
        (minimumRate,rate,maximumRate)=rates
        encoder=vt
        pool=newPool
        size=(width,height)
        requestedHeight=limit
        requestedFPS=fps
        sessionMaxFPS=fps
        force=true
    }
    private func configuration(_ width:Int,_ height:Int,_ fps:Int)->SCStreamConfiguration{
        let config=SCStreamConfiguration()
        config.width=width
        config.height=height
        config.minimumFrameInterval=CMTime(value:1,timescale:CMTimeScale(fps))
        config.queueDepth=3
        config.showsCursor=false
        config.capturesAudio=false
        config.pixelFormat=kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange
        return config
    }
    private func cadence(_ fps:Int)->DispatchTimeInterval {
        return .nanoseconds(1_000_000_000/fps)
    }
    // Serialize ScreenCaptureKit updates even if the user switches rapidly.
    // A pending update is followed only by the latest requested cadence.
    private func syncCapture(){
        guard active,!changingFPS,captureFPS != requestedFPS || (!synthetic && captureSize != sourceSize) else{return}
        let fps=requestedFPS
        if synthetic {
            testTimer?.schedule(deadline:.now(),repeating:cadence(fps))
            captureFPS=fps
            return
        }
        guard let stream=stream else{return}
        changingFPS=true
        let nextSize=sourceSize
        let next=configuration(nextSize.0,nextSize.1,fps)
        stream.updateConfiguration(next){[weak self] error in
            guard let self=self else{return}
            self.queue.async{
                self.changingFPS=false
                guard self.active else{return}
                if error != nil {DispatchQueue.main.async{self.onFailure?()};return}
                self.captureSize=nextSize
                self.captureFPS=fps
                self.syncCapture()
            }
        }
    }
    func changeVideo(height:Int?,fps:Int?){
        queue.async { [weak self] in
            guard let self=self,self.active else{return}
            let targetHeight=height ?? self.requestedHeight
            let targetFPS=fps ?? self.requestedFPS
            // Recheck the pinned display on the existing lease, including when
            // a user changes HiDPI mode while the session is already active.
            if let id=self.displayID {
                guard id==CGMainDisplayID(),let mode=CGDisplayCopyDisplayMode(id) else{
                    DispatchQueue.main.async{self.onFailure?()};return
                }
                let next=self.fit(mode.pixelWidth,mode.pixelHeight,limit:2160)
                if self.sourceSize != next {
                    self.lastFrame=nil
                    self.sourceSize=next
                    self.force=true
                }
            }
            guard targetHeight != self.requestedHeight || targetFPS != self.requestedFPS ||
                    (!self.synthetic && self.captureSize != self.sourceSize) else{return}
            do {
                try self.configure(height:targetHeight,fps:targetFPS)
                self.syncCapture()
                if self.force,let frame=self.lastFrame {self.encode(frame)}
            }catch{ DispatchQueue.main.async{ self.onFailure?() } }
        }
    }
    private func scaled(_ source:CVPixelBuffer)->CVPixelBuffer?{
        guard let pool=pool,let transfer=transfer else{return source}
        var dest:CVPixelBuffer?
        let bounds=[kCVPixelBufferPoolAllocationThresholdKey:5] as CFDictionary
        let result=CVPixelBufferPoolCreatePixelBufferWithAuxAttributes(nil,pool,bounds,&dest)
        if result==kCVReturnWouldExceedAllocationThreshold {return nil}
        guard result==kCVReturnSuccess,let dest=dest,
          VTPixelTransferSessionTransferImage(transfer,from:source,to:dest)==noErr else{
            DispatchQueue.main.async{ [weak self] in self?.onFailure?() }
            return nil
        }
        return dest
    }
    // ScreenCaptureKit only starts after the native confirmation dialog.
    @MainActor func capture(test:Bool,height:Int,fps:Int) async throws {
        synthetic=test
        captureFPS=fps
        if test {
            let dims=CommandLine.arguments.contains("--large") ? (3072,1728):(2560,1440)
            try queue.sync { sourceSize=dims;try configure(height:height,fps:fps) }
            let t=DispatchSource.makeTimerSource(queue:queue)
            testTimer=t
            stillSource=CommandLine.arguments.contains("--still")
            t.schedule(deadline:.now(),repeating:stillSource ? .milliseconds(500):cadence(fps))
            let strideOffsets=Array(stride(from:45,to:1120,by:58))
            t.setEventHandler{ [weak self] in
                guard let self=self else{return}
                if self.stillSource,let image=self.lastFrame{
                    if self.force || Date().timeIntervalSince(self.lastTime)>1.5 {self.encode(image)}
                    return
                }
                var pixel:CVPixelBuffer?
                let options=[kCVPixelBufferIOSurfacePropertiesKey:[:] as [String:String]] as CFDictionary
                guard CVPixelBufferCreate(nil,dims.0,dims.1,kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange,options,&pixel)==0,let pixel=pixel else{return}
                CVPixelBufferLockBaseAddress(pixel,[])
                for plane in 0..<2{
                    let length=CVPixelBufferGetBytesPerRowOfPlane(pixel,plane)*CVPixelBufferGetHeightOfPlane(pixel,plane)
                    memset(CVPixelBufferGetBaseAddressOfPlane(pixel,plane),plane==0 ? 45:128,length)
                }
                // Synthetic moving window with high-contrast text-like rows.
                if let y=CVPixelBufferGetBaseAddressOfPlane(pixel,0){
                    let stride=CVPixelBufferGetBytesPerRowOfPlane(pixel,0)
                    let x=abs((Int(self.count)*11)%2112-1056)
                    for row in 0..<920{
                        let p=y.advanced(by:(row+180)*stride+x+160)
                        memset(p,row<52 ? 118:222,1200)
                        if row>80 && row%24<8 {
                            for start in strideOffsets {memset(p.advanced(by:start),35,30+start%17)}
                        }
                    }
                }
                CVPixelBufferUnlockBaseAddress(pixel,[])
                self.lastFrame=pixel
                self.encode(pixel)
            }
            t.resume()
            return
        }
        let available=try await SCShareableContent.excludingDesktopWindows(false,onScreenWindowsOnly:true)
        guard let display=available.displays.first(where:{$0.displayID==CGMainDisplayID()}),
              let mode=CGDisplayCopyDisplayMode(display.displayID),process.isRunning else {throw MediaError.failed}
        let native=fit(mode.pixelWidth,mode.pixelHeight,limit:2160)
        let config=configuration(native.0,native.1,fps)
        try queue.sync { displayID=display.displayID;captureSize=native;sourceSize=native;try configure(height:height,fps:fps) }
        let filter=SCContentFilter(display:display,excludingWindows:[])
        let capture=SCStream(filter:filter,configuration:config,delegate:self)
        stream=capture
        try capture.addStreamOutput(self,type:.screen,sampleHandlerQueue:queue)
        try await capture.startCapture()
        // Refresh a static screen when the receiver requests a key frame.
        let timer=DispatchSource.makeTimerSource(queue:queue)
        testTimer=timer
        timer.schedule(deadline:.now()+1,repeating:.milliseconds(500))
        timer.setEventHandler{[weak self] in
            guard let self=self,let last=self.lastFrame else{return}
            if self.force || Date().timeIntervalSince(self.lastTime)>1.5 { self.encode(last) }
        }
        timer.resume()
    }
    private var lastFrame:CVPixelBuffer?
    private var lastTime=Date.distantPast
    func stream(_ stream:SCStream,didStopWithError error:Error){
        DispatchQueue.main.async{[weak self] in self?.onFailure?()}
    }
    func stream(_ stream:SCStream,didOutputSampleBuffer sampleBuffer:CMSampleBuffer,of type:SCStreamOutputType){
        guard type == .screen, sampleBuffer.isValid,
              let attachments=CMSampleBufferGetSampleAttachmentsArray(sampleBuffer,createIfNecessary:false) as? [[SCStreamFrameInfo:Any]],
              let status=attachments.first?[.status] as? Int,status==SCFrameStatus.complete.rawValue,
              let image=sampleBuffer.imageBuffer,
              CVPixelBufferGetWidth(image)==sourceSize.0,
              CVPixelBufferGetHeight(image)==sourceSize.1 else{return}
        lastFrame=image
        encode(image)
    }
    private func encode(_ source:CVPixelBuffer){
        guard active,connected,let vt=encoder else{return}
        if inFlight>=2{
            if waiting {merged+=1}
            waiting=true
            return
        }
        guard let image=scaled(source) else{return}
        let props=force ? [kVTEncodeFrameOptionKey_ForceKeyFrame:true] as CFDictionary:nil
        if force {lastKey=ProcessInfo.processInfo.systemUptime}
        force=false
        lastTime=Date()
        count+=1
        let pts=CMClockGetTime(CMClockGetHostTimeClock())
        inFlight+=1
        peak=max(peak,inFlight)
        let start=DispatchTime.now().uptimeNanoseconds
        let code=VTCompressionSessionEncodeFrame(vt,imageBuffer:image,presentationTimeStamp:pts,duration:.invalid,frameProperties:props,infoFlagsOut:nil){[weak self] status,_,sample in
            guard let self=self else{return}
            let ms=Double(DispatchTime.now().uptimeNanoseconds-start)/1_000_000
            let packet=(status==noErr ? sample.flatMap(self.framedAnnexB):nil)
            if let packet=packet {
                do{self.writer.lock();defer{self.writer.unlock()};try self.input.fileHandleForWriting.write(contentsOf:packet)}
                catch{DispatchQueue.main.async{self.onFailure?()}}
            }
            self.queue.async {
                self.inFlight-=1
                guard self.active else{return}
                if packet==nil {self.force=true}
                else if self.latencies.count<1024 {self.latencies.append(ms)}
                if self.waiting,let latest=self.lastFrame{
                    self.waiting=false
                    self.encode(latest)
                }
            }
        }
        if code != noErr {
            inFlight-=1
            DispatchQueue.main.async{[weak self] in self?.onFailure?()}
        }
    }
    // Write the length prefix, parameter sets and AVCC payload into a single
    // owned packet. Replace the NAL lengths in our copy, never the source.
    private func framedAnnexB(_ sample:CMSampleBuffer)->Data?{
        guard let block=sample.dataBuffer,let format=sample.formatDescription else{return nil}
        let n=CMBlockBufferGetDataLength(block)
        guard n>4,n<8*1024*1024 else{return nil}
        var packet=Data(count:4)
        packet.reserveCapacity(n+512)
        let att=CMSampleBufferGetSampleAttachmentsArray(sample,createIfNecessary:false) as? [[CFString:Any]]
        if att?.first?[kCMSampleAttachmentKey_NotSync] as? Bool != true {
            for i in 0..<2 {
                var p:UnsafePointer<UInt8>?,len=0
                var header:Int32=0
                guard CMVideoFormatDescriptionGetH264ParameterSetAtIndex(format,parameterSetIndex:i,parameterSetPointerOut:&p,parameterSetSizeOut:&len,parameterSetCountOut:nil,nalUnitHeaderLengthOut:&header)==noErr,header==4,let p=p else{return nil}
                packet.append(contentsOf:[0,0,0,1]);packet.append(p,count:len)
            }
        }
        let start=packet.count
        guard start+n-4 <= 8*1024*1024 else{return nil}
        packet.count=start+n
        let valid=packet.withUnsafeMutableBytes { (buf:UnsafeMutableRawBufferPointer)->Bool in
            guard let dst=buf.baseAddress,
                CMBlockBufferCopyDataBytes(block,atOffset:0,dataLength:n,destination:dst.advanced(by:start))==noErr else{return false}
            buf.storeBytes(of:UInt32(buf.count-4).bigEndian,as:UInt32.self)
            var offset=start
            while offset+4<=buf.count{
                let length=Int(UInt32(bigEndian:buf.loadUnaligned(fromByteOffset:offset,as:UInt32.self)))
                guard length>0, length<=buf.count-offset-4 else{return false}
                buf.storeBytes(of:UInt32(1).bigEndian,toByteOffset:offset,as:UInt32.self)
                offset+=4+length
            }
            return offset==buf.count
        }
        return valid ? packet:nil
    }
    func stop(){
        onFailure=nil
        answer=nil
        testTimer?.cancel()
        output.fileHandleForReading.readabilityHandler=nil
        if process.isRunning {process.terminate()}
        if let stream=stream {stream.stopCapture(completionHandler:nil)}
        queue.async { [self] in
            active=false
            writer.lock()
            try? input.fileHandleForWriting.close()
            writer.unlock()
            try? output.fileHandleForReading.close()
            if let vt=encoder {VTCompressionSessionInvalidate(vt);encoder=nil}
            lastFrame=nil;pool=nil
            if let transfer=transfer {VTPixelTransferSessionInvalidate(transfer);self.transfer=nil}
        }
    }
}
