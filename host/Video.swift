import Foundation
import ScreenCaptureKit
import VideoToolbox
import CoreMedia
import CoreGraphics

enum MediaError: Error { case failed }
final class Encoder: NSObject, SCStreamOutput, SCStreamDelegate {
    let queue = DispatchQueue(label:"mini.video.frames",qos:.userInteractive)
    let process=Process()
    let input=Pipe(), output=Pipe()
    var stream:SCStream?
    var encoder:VTCompressionSession?
    var force=true, active=true
    // Resolution changes replace the encoder on the serial frame queue.
    // Capture stays at the source resolution (up to QHD) for instant promotion
    // and a new key frame even when the desktop itself has stopped moving.
    private var sourceSize=(0,0)
    private var transfer:VTPixelTransferSession?
    private var pool:CVPixelBufferPool?
    private var rate=6_000_000
    private var minimumRate=1_500_000
    private var maximumRate=9_000_000
    private var requestedHeight=0
    private var requestedFPS=30
    private var captureFPS=30
    private var changingFPS=false
    private var synthetic=false
    var count:Int64=0
    var size=(0,0)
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
                    if cmd=="K"{self.force=true}
                    if cmd.hasPrefix("L "),let loss=Int(cmd.dropFirst(2)),let vt=self.encoder {
                        if loss>10 {self.rate=max(self.minimumRate,self.rate*3/4)}
                        else if loss<3 {self.rate=min(self.maximumRate,self.rate+self.maximumRate/40)}
                        VTSessionSetProperty(vt,key:kVTCompressionPropertyKey_AverageBitRate,value:self.rate as CFNumber)
                    }
                }
            }
        }
    }
    func write(_ data:Data)throws {
        var n=UInt32(data.count).bigEndian
        var block=Data(bytes:&n,count:4)
        block.append(data)
        try input.fileHandleForWriting.write(contentsOf:block)
    }
    private func fit(_ width:Int,_ height:Int,limit:Int)->(Int,Int){
        let scale=min(1.0,Double(limit)/Double(height),Double(limit)*16/9/Double(width))
        return (Int((Double(width)*scale/2).rounded())*2,Int((Double(height)*scale/2).rounded())*2)
    }
    private func configure(height limit:Int,fps:Int)throws {
        guard [15,30,60].contains(fps),[720,1080,1440].contains(limit),sourceSize.0>0,sourceSize.1>0 else { throw MediaError.failed }
        let (width,height)=fit(sourceSize.0,sourceSize.1,limit:limit)
        if size == (width,height) && fps==requestedFPS {requestedHeight=limit;return}
        let base:(Int,Int,Int)
        switch height {
        case ...720: base=(750_000,2_500_000,4_000_000)
        case ...1080: base=(1_500_000,6_000_000,9_000_000)
        default: base=(3_000_000,12_000_000,16_000_000)
        }
        // Preserve detail during motion without doubling the rate for 60 fps.
        let percent = fps == 60 ? 150 : (fps == 15 ? 75 : 100)
        let rates=(base.0*percent/100,base.1*percent/100,base.2*percent/100)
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
          kVTCompressionPropertyKey_MaxKeyFrameInterval:fps*3/2,
          kVTCompressionPropertyKey_MaxKeyFrameIntervalDuration:1.5]
        guard VTSessionSetProperties(vt,propertyDictionary:properties as CFDictionary)==noErr,
            VTCompressionSessionPrepareToEncodeFrames(vt)==noErr else{throw MediaError.failed}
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
        guard active,!changingFPS,captureFPS != requestedFPS else{return}
        let fps=requestedFPS
        if synthetic {
            testTimer?.schedule(deadline:.now(),repeating:cadence(fps))
            captureFPS=fps
            return
        }
        guard let stream=stream else{return}
        changingFPS=true
        let next=configuration(sourceSize.0,sourceSize.1,fps)
        stream.updateConfiguration(next){[weak self] error in
            guard let self=self else{return}
            self.queue.async{
                self.changingFPS=false
                guard self.active else{return}
                if error != nil {DispatchQueue.main.async{self.onFailure?()};return}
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
            guard targetHeight != self.requestedHeight || targetFPS != self.requestedFPS else{return}
            do {
                try self.configure(height:targetHeight,fps:targetFPS)
                self.syncCapture()
                if let frame=self.lastFrame {self.encode(frame)}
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
            try queue.sync { sourceSize=(2560,1440);try configure(height:height,fps:fps) }
            let t=DispatchSource.makeTimerSource(queue:queue)
            testTimer=t
            t.schedule(deadline:.now(),repeating:cadence(fps))
            let strideOffsets=Array(stride(from:45,to:1120,by:58))
            t.setEventHandler{ [weak self] in
                guard let self=self else{return}
                var pixel:CVPixelBuffer?
                let options=[kCVPixelBufferIOSurfacePropertiesKey:[:] as [String:String]] as CFDictionary
                guard CVPixelBufferCreate(nil,2560,1440,kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange,options,&pixel)==0,let pixel=pixel else{return}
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
                self.encode(pixel)
            }
            t.resume()
            return
        }
        let available=try await SCShareableContent.excludingDesktopWindows(false,onScreenWindowsOnly:true)
        guard let display=available.displays.first(where:{$0.displayID==CGMainDisplayID()}),
              let mode=CGDisplayCopyDisplayMode(display.displayID),process.isRunning else {throw MediaError.failed}
        let native=fit(mode.pixelWidth,mode.pixelHeight,limit:1440)
        let config=configuration(native.0,native.1,fps)
        try queue.sync { sourceSize=native;try configure(height:height,fps:fps) }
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
              let image=sampleBuffer.imageBuffer else{return}
        lastFrame=image
        encode(image)
    }
    private func encode(_ source:CVPixelBuffer){
        guard active,let vt=encoder,let image=scaled(source) else{return}
        let props=force ? [kVTEncodeFrameOptionKey_ForceKeyFrame:true] as CFDictionary:nil
        force=false
        lastTime=Date()
        count+=1
        let pts=CMClockGetTime(CMClockGetHostTimeClock())
        let code=VTCompressionSessionEncodeFrame(vt,imageBuffer:image,presentationTimeStamp:pts,duration:.invalid,frameProperties:props,infoFlagsOut:nil){[weak self] status,_,sample in
            guard let self=self,status==noErr,let sample=sample,let data=self.annexB(sample) else{return}
            do{try self.write(data)}catch{DispatchQueue.main.async{ self.onFailure?() }}
        }
        if code != noErr {DispatchQueue.main.async{ [weak self] in self?.onFailure?() }}
    }
    private func annexB(_ sample:CMSampleBuffer)->Data?{
        guard let block=sample.dataBuffer,let format=sample.formatDescription else{return nil}
        let n=CMBlockBufferGetDataLength(block)
        guard n>4,n<8*1024*1024 else{return nil}
        var bytes=Data(count:n)
        let ok=bytes.withUnsafeMutableBytes {CMBlockBufferCopyDataBytes(block,atOffset:0,dataLength:n,destination:$0.baseAddress!)}
        guard ok==0 else{return nil}
        var out=Data()
        let prefix:[UInt8]=[0,0,0,1]
        let att=CMSampleBufferGetSampleAttachmentsArray(sample,createIfNecessary:false) as? [[CFString:Any]]
        if att?.first?[kCMSampleAttachmentKey_NotSync] as? Bool != true {
            for i in 0..<2 {
                var p:UnsafePointer<UInt8>?,len=0
                var header:Int32=0
                guard CMVideoFormatDescriptionGetH264ParameterSetAtIndex(format,parameterSetIndex:i,parameterSetPointerOut:&p,parameterSetSizeOut:&len,parameterSetCountOut:nil,nalUnitHeaderLengthOut:&header)==noErr,header==4,let p=p else{return nil}
                out.append(contentsOf:prefix);out.append(p,count:len)
            }
        }
        var offset=0
        while offset+4<=n {
            let length=bytes[offset..<(offset+4)].reduce(0){$0*256+Int($1)}
            offset+=4
            guard length>0,offset+length<=n else{return nil}
            out.append(contentsOf:prefix);out.append(bytes[offset..<(offset+length)])
            offset+=length
        }
        return offset==n ? out:nil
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
            if let vt=encoder {VTCompressionSessionInvalidate(vt);encoder=nil}
            lastFrame=nil;pool=nil
            if let transfer=transfer {VTPixelTransferSessionInvalidate(transfer);self.transfer=nil}
        }
    }
}
