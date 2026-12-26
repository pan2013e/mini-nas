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
    var rate=4_000_000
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
                        if loss>10 {self.rate=max(900_000,self.rate*3/4)}
                        else if loss<3 {self.rate=min(6_000_000,self.rate+150_000)}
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
    func configure(_ width:Int,_ height:Int)throws {
        var session:VTCompressionSession?
        let spec=[kVTVideoEncoderSpecification_EnableHardwareAcceleratedVideoEncoder:true] as CFDictionary
        let ret=VTCompressionSessionCreate(allocator:nil,width:Int32(width),height:Int32(height),codecType:kCMVideoCodecType_H264,encoderSpecification:spec,imageBufferAttributes:nil,compressedDataAllocator:nil,outputCallback:nil,refcon:nil,compressionSessionOut:&session)
        guard ret==noErr,let vt=session else {throw MediaError.failed}
        encoder=vt
        let properties:[CFString:Any]=[
          kVTCompressionPropertyKey_RealTime:true,
          kVTCompressionPropertyKey_AllowFrameReordering:false,
          kVTCompressionPropertyKey_ProfileLevel:kVTProfileLevel_H264_Baseline_AutoLevel,
          kVTCompressionPropertyKey_AverageBitRate:rate,
          kVTCompressionPropertyKey_ExpectedFrameRate:30,
          kVTCompressionPropertyKey_MaxKeyFrameInterval:45,
          kVTCompressionPropertyKey_MaxKeyFrameIntervalDuration:1.5]
        guard VTSessionSetProperties(vt,propertyDictionary:properties as CFDictionary)==noErr,
            VTCompressionSessionPrepareToEncodeFrames(vt)==noErr else{throw MediaError.failed}
        size=(width,height)
    }
    // ScreenCaptureKit only starts after the native confirmation dialog.
    @MainActor func capture(test:Bool) async throws {
        if test {
            try configure(640,360)
            let t=DispatchSource.makeTimerSource(queue:queue)
            testTimer=t
            t.schedule(deadline:.now(),repeating:.milliseconds(33))
            t.setEventHandler{ [weak self] in
                guard let self=self else{return}
                var pixel:CVPixelBuffer?
                let options=[kCVPixelBufferIOSurfacePropertiesKey:[:] as [String:String]] as CFDictionary
                guard CVPixelBufferCreate(nil,640,360,kCVPixelFormatType_32BGRA,options,&pixel)==0,let pixel=pixel else{return}
                CVPixelBufferLockBaseAddress(pixel,[])
                memset(CVPixelBufferGetBaseAddress(pixel),Int32(60+self.count%120),CVPixelBufferGetDataSize(pixel))
                CVPixelBufferUnlockBaseAddress(pixel,[])
                self.encode(pixel)
            }
            t.resume()
            return
        }
        let available=try await SCShareableContent.excludingDesktopWindows(false,onScreenWindowsOnly:true)
        guard let display=available.displays.first(where:{$0.displayID==CGMainDisplayID()}),
              let mode=CGDisplayCopyDisplayMode(display.displayID),process.isRunning else {throw MediaError.failed}
        let scale=min(1,1920.0/Double(mode.pixelWidth),1080.0/Double(mode.pixelHeight))
        let config=SCStreamConfiguration()
        config.width=Int(Double(mode.pixelWidth)*scale)/2*2
        config.height=Int(Double(mode.pixelHeight)*scale)/2*2
        config.minimumFrameInterval=CMTime(value:1,timescale:30)
        config.queueDepth=3
        config.showsCursor=false
        config.capturesAudio=false
        config.pixelFormat=kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange
        try configure(config.width,config.height)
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
    private func encode(_ image:CVPixelBuffer){
        guard active,let vt=encoder else{return}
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
            lastFrame=nil
        }
    }
}
