import AVFoundation
import AppKit
import CoreAudio
import Foundation
import ScreenCaptureKit

@available(macOS 14.2, *)
final class MicDevice {
  var tap = AudioObjectID(0), device = AudioObjectID(0)
  var engine = AVAudioEngine()
  let player = AVAudioPlayerNode()
  let format = AVAudioFormat(standardFormatWithSampleRate: 48000, channels: 2)!
  private var queued = 0
  func enqueue(_ pcm: AVAudioPCMBuffer) throws {
    guard tap != 0, device != 0, engine.isRunning, queued < 7 else { return }
    queued += 1
    player.scheduleBuffer(pcm, completionCallbackType: .dataPlayedBack) { [weak self] _ in
      DispatchQueue.main.async { self?.queued -= 1 }
    }
    if !player.isPlaying && queued >= 2 {
      if #available(macOS 27, *) { try player.playAudio() } else { player.play() }
    }
  }
  func prepare() throws {
    engine.attach(player)
    if #available(macOS 27, *) {
      try engine.connectNode(player, to: engine.mainMixerNode, format: format)
    } else {
      engine.connect(player, to: engine.mainMixerNode, format: format)
    }
    engine.prepare()
    var pid = getpid()
    var data = AudioObjectID(0)
    var size = UInt32(4)
    var addr = AudioObjectPropertyAddress(
      mSelector: kAudioHardwarePropertyTranslatePIDToProcessObject,
      mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
    let result = AudioObjectGetPropertyData(
      AudioObjectID(kAudioObjectSystemObject), &addr, 4, &pid, &size, &data)
    guard result == 0, data != 0 else { throw NSError(domain: "process", code: Int(result)) }
    let description = CATapDescription(stereoMixdownOfProcesses: [data])
    description.name = "Mini NAS Mic Channel"
    description.isPrivate = false
    if #available(macOS 26.0, *) { description.isProcessRestoreEnabled = false }
    description.muteBehavior = .muted
    let create = AudioHardwareCreateProcessTap(description, &tap)
    guard create == noErr else { throw NSError(domain: "tap", code: Int(create)) }
    let settings: [String: Any] = [
      kAudioAggregateDeviceNameKey: "Mini NAS Microphone",
      kAudioAggregateDeviceUIDKey: "dev.local.mininas.mic." + description.uuid.uuidString,
      kAudioAggregateDeviceIsPrivateKey: false,
      kAudioAggregateDeviceTapListKey: [
        [kAudioSubTapUIDKey: description.uuid.uuidString, kAudioSubTapDriftCompensationKey: true]
      ],
    ]
    let make = AudioHardwareCreateAggregateDevice(settings as CFDictionary, &device)
    guard make == noErr else { throw NSError(domain: "aggregate", code: Int(make)) }
    try engine.start()
  }
  func stop() {
    player.stop()
    engine.stop()
    if device != 0 {
      AudioHardwareDestroyAggregateDevice(device)
      device = 0
    }
    if tap != 0 {
      AudioHardwareDestroyProcessTap(tap)
      tap = 0
    }
  }
}

// ScreenCaptureKit supplies Float32 PCM. Accumulate complete 20 ms packets
// independently of the screen frame rate. No microphone capture on the Mac.
final class SoundSource: NSObject, SCStreamOutput, SCStreamDelegate {
  let queue = DispatchQueue(label: "mini.audio.encode")
  let fmt = AVAudioFormat(standardFormatWithSampleRate: 48000, channels: 2)!
  let codec: AVAudioConverter
  let input: AVAudioPCMBuffer
  let packet: AVAudioCompressedBuffer
  var stream: SCStream?
  var timer: DispatchSourceTimer?
  let send: (Data) throws -> Void
  let failed: () -> Void
  var index = 0
  init(send: @escaping (Data) throws -> Void, failed: @escaping () -> Void) throws {
    self.send = send
    self.failed = failed
    guard let opus = opusFormat(), let codec = AVAudioConverter(from: fmt, to: opus),
      let pcm = AVAudioPCMBuffer(pcmFormat: fmt, frameCapacity: 960)
    else { throw MediaError.failed }
    codec.bitRate = 96000
    self.codec = codec
    input = pcm
    packet = AVAudioCompressedBuffer(
      format: opus, packetCapacity: 1, maximumPacketSize: codec.maximumOutputPacketSize)
  }
  func emit() throws {
    var done = false
    var error: NSError?
    let status = codec.convert(to: packet, error: &error) { [self] _, flag in
      if done {
        flag.pointee = .noDataNow
        return nil
      }
      done = true
      flag.pointee = .haveData
      return self.input
    }
    guard status == .haveData, packet.packetCount == 1 else { throw MediaError.failed }
    try send(Data(bytes: packet.data, count: Int(packet.byteLength)))
    input.frameLength = 0
  }
  func testTone() {
    let t = DispatchSource.makeTimerSource(queue: queue)
    timer = t
    t.schedule(deadline: .now(), repeating: .milliseconds(20))
    t.setEventHandler { [weak self] in
      guard let self = self else { return }
      self.input.frameLength = 960
      for i in 0..<960 {
        let v = Float(sin(Double(self.index) * 2 * Double.pi * 440 / 48000) * 0.05)
        self.index += 1
        self.input.floatChannelData![0][i] = v
        self.input.floatChannelData![1][i] = v
      }
      do { try self.emit() } catch { self.failed() }
    }
    t.resume()
  }
  @MainActor func start() async throws {
    let content = try await SCShareableContent.excludingDesktopWindows(
      false, onScreenWindowsOnly: true)
    guard let display = content.displays.first(where: { $0.displayID == CGMainDisplayID() }) else {
      throw MediaError.failed
    }
    try Task.checkCancellation()
    let config = SCStreamConfiguration()
    config.width = 16
    config.height = 16
    config.minimumFrameInterval = CMTime(value: 1, timescale: 1)
    if #available(macOS 15.0, *) { config.captureMicrophone = false }
    config.capturesAudio = true
    config.excludesCurrentProcessAudio = true
    config.sampleRate = 48000
    config.channelCount = 2
    let filter = SCContentFilter(display: display, excludingWindows: [])
    let capture = SCStream(filter: filter, configuration: config, delegate: self)
    stream = capture
    try capture.addStreamOutput(self, type: .audio, sampleHandlerQueue: queue)
    try await capture.startCapture()
    if Task.isCancelled {
      stop()
      throw MediaError.failed
    }
  }
  func stream(_ stream: SCStream, didStopWithError error: Error) { failed() }
  func stream(
    _ stream: SCStream, didOutputSampleBuffer sample: CMSampleBuffer, of type: SCStreamOutputType
  ) {
    guard type == .audio, sample.isValid, sample.numSamples > 0 else { return }
    guard let desc = sample.formatDescription,
      let asbd = CMAudioFormatDescriptionGetStreamBasicDescription(desc),
      asbd.pointee.mSampleRate == 48000, asbd.pointee.mFormatID == kAudioFormatLinearPCM,
      asbd.pointee.mBitsPerChannel == 32, asbd.pointee.mFormatFlags & kAudioFormatFlagIsFloat != 0,
      asbd.pointee.mChannelsPerFrame == 2
    else {
      failed()
      return
    }
    do {
      try sample.withAudioBufferList { list, _ in
        guard list.count == 2 || list.count == 1 else { throw MediaError.failed }
        var offset = 0
        while offset < sample.numSamples {
          let begin = Int(input.frameLength)
          let n = min(960 - begin, sample.numSamples - offset)
          for ch in 0..<2 {
            let b = list[list.count == 1 ? 0 : ch]
            let stride = list.count == 1 ? 2 : 1
            guard let data = b.mData?.assumingMemoryBound(to: Float.self),
              Int(b.mDataByteSize) >= 4 * stride * (offset + n)
            else { throw MediaError.failed }
            let dest = input.floatChannelData![ch]
            if stride == 1 {
              dest.advanced(by: begin).update(from: data.advanced(by: offset), count: n)
            } else {
              for i in 0..<n { dest[begin + i] = data[(offset + i) * 2 + ch] }
            }
          }
          offset += n
          input.frameLength += UInt32(n)
          if input.frameLength == 960 { try emit() }
        }
      }
    } catch { failed() }
  }
  func stop() {
    timer?.cancel()
    stream?.stopCapture(completionHandler: nil)
    stream = nil
  }
}
func opusFormat() -> AVAudioFormat? {
  AVAudioFormat(settings: [
    AVFormatIDKey: kAudioFormatOpus, AVSampleRateKey: 48000, AVNumberOfChannelsKey: 2,
  ])
}

@available(macOS 14.2, *)
final class MicSink {
  let fmt = AVAudioFormat(standardFormatWithSampleRate: 48000, channels: 2)!
  var device: MicDevice?
  var route: MicRoute?
  var inputDevice:AudioDeviceID? {route?.input ?? device?.device}
  let codec: AVAudioConverter
  let packet: AVAudioCompressedBuffer
  var decoded = 0
  var signal = false
  init(test: Bool) throws {
    guard let opus = opusFormat(), let codec = AVAudioConverter(from: opus, to: fmt) else {
      throw MediaError.failed
    }
    self.codec = codec
    packet = AVAudioCompressedBuffer(format: opus, packetCapacity: 1, maximumPacketSize: 1276)
    if !test && useMicDriver {
      let selected=MicRoute()
      try selected.start()
      route=selected
    }else if !test {
      let d = MicDevice()
      do {
        try d.prepare()
        device = d
      } catch {
        d.stop()
        throw error
      }
    }
  }
  func receive(_ data: Data) throws {
    guard data.count > 0, data.count <= 1275,
      let out = AVAudioPCMBuffer(pcmFormat: fmt, frameCapacity: 5760)
    else { throw MediaError.failed }
    data.copyBytes(to: packet.data.assumingMemoryBound(to: UInt8.self), count: data.count)
    packet.byteLength = UInt32(data.count)
    packet.packetCount = 1
    packet.packetDescriptions?[0] = AudioStreamPacketDescription(
      mStartOffset: 0, mVariableFramesInPacket: 0, mDataByteSize: UInt32(data.count))
    var used = false
    var error: NSError?
    let status = codec.convert(to: out, error: &error) { [self] _, flag in
      if used {
        flag.pointee = .noDataNow
        return nil
      }
      used = true
      flag.pointee = .haveData
      return self.packet
    }
    guard status != .error else { throw MediaError.failed }
    if out.frameLength > 0 {
      decoded += 1
      if device == nil && route == nil {
        signal =
          signal
          || UnsafeBufferPointer(start: out.floatChannelData![0], count: Int(out.frameLength))
            .contains { abs($0) > 0.0001 }
      }
      if let route=route {route.send(out)}else{ try device?.enqueue(out) }
    }
  }
  func stop() {
    route?.stop();route=nil
    device?.stop()
    device = nil
  }
}

@available(macOS 14.2, *)
@MainActor final class AudioLink {
  static var live = [String: AudioLink]()
  let kind: String, session: String
  var requestID: String?
  var expires = Date().addingTimeInterval(35)
  let child = Process(), input = Pipe(), output = Pipe()
  var buf = Data()
  var sink: MicSink?
  var sound: SoundSource?
  var dialog: NSAlert?
  private var approved=false, remember=false
  var task: Task<Void, Never>?
  init(_ kind: String, _ session: String, _ id: String) {
    self.kind = kind
    self.session = session
    self.requestID = id
  }
  var current: Bool { Self.live[kind] === self }
  func stop(_ why: String = "声音连接已结束。") {
    guard current else { return }
    Self.live[kind] = nil
    if let id = requestID {
      finish(id, Response(ok: false, error: why))
      requestID = nil
    }
    if let dialog = dialog {
      dialog.window.orderOut(nil)
      app.abortModal()
    }
    task?.cancel()
    sound?.stop()
    sink?.stop()
    output.fileHandleForReading.readabilityHandler = nil
    if child.isRunning { child.terminate() }
    try? input.fileHandleForWriting.close()
  }
  static func handle(_ req: Request, _ session: String, _ id: String) {
    guard let kind = req.channel, ["sound", "mic"].contains(kind) else {
      finish(id, Response(ok: false, error: "声音方向无效。"))
      return
    }
    if req.op == "audioStart" {
      guard live[kind] == nil, alert == nil, pending == nil,
        !live.values.contains(where: { $0.requestID != nil || $0.session != session }),
        let sdp = req.sdp, sdp.utf8.count < 65536, sdp.contains("m=audio "),
        !sdp.contains("m=video ")
      else {
        finish(id, Response(ok: false, error: "声音通道正忙或协商失败。"))
        return
      }
      let link = AudioLink(kind, session, id)
      live[kind] = link
      DispatchQueue.main.async { link.open(sdp,prior:req.prior==true) }
      return
    }
    guard let link = live[kind], link.session == session else {
      finish(id, Response(ok: false, error: "声音连接已结束。"))
      return
    }
    if req.op == "audioStop" {
      link.stop()
      finish(id, Response())
      return
    }
    guard link.requestID == nil else {
      finish(id, Response(ok: false, error: "等待确认。"))
      return
    }
    link.expires = Date().addingTimeInterval(12)
    let inUse = link.sink?.inputDevice.flatMap { LocalAudio.number($0, kAudioDevicePropertyDeviceIsRunningSomewhere).map { $0 != 0 } }
    finish(id, Response(decoded: link.sink?.decoded, signal: testing ? link.sink?.signal : nil, micInUse: inUse, speakerMuted: speakerGuard.active ? speakerGuard.confirmed : nil, micDefault:link.sink?.route?.selected))
  }
  func open(_ sdp: String,prior:Bool) {
    guard current else { return }
    approved = !prior
    remember = testing && args.contains("--test-trust") && !prior
    if !testing && !prior {
      let prompt = NSAlert()
      prompt.messageText = kind == "sound" ? "允许这次收听 Mac 系统声音？" : "允许这次接收远端麦克风？"
      prompt.informativeText =
        kind == "sound"
        ? "网页桌面将听到应用音频、通知和通话声。不会采集 Mac 麦克风。"
        : useMicDriver ? "本次临时将系统默认输入切换到 Mini NAS Microphone。使用默认输入的应用也能听到你。停止后将尝试恢复原输入，保留手动切换。"
        : "创建临时输入 Mini NAS Microphone。Mac 上使用该输入的应用可以听到浏览器传来的声音。"
      prompt.addButton(withTitle: "取消")
      prompt.informativeText += " 信任 30 天后，此浏览器每次手动开启将免确认，可在管理中心设置中撤销。"
      prompt.addButton(withTitle:"本次登录允许")
      prompt.addButton(withTitle:"信任 30 天")
      dialog = prompt
      app.activate(ignoringOtherApps: true)
      let response = prompt.runModal()
      dialog = nil
      guard current else { return }
      remember = response == .alertThirdButtonReturn
      guard remember || response == .alertSecondButtonReturn else {
        stop("Mac 未允许此次声音传输。")
        return
      }
    }
    do {
      child.executableURL = helper
      child.arguments = [kind == "sound" ? "--audio" : "--mic"]
      child.standardInput = input
      child.standardOutput = output
      child.standardError = FileHandle.nullDevice
      child.terminationHandler = { [weak self] _ in
        DispatchQueue.main.async { self?.stop("声音协商失败。") }
      }
      output.fileHandleForReading.readabilityHandler = { [weak self] f in
        let data = f.availableData
        if data.isEmpty {
          f.readabilityHandler = nil
          return
        }
        DispatchQueue.main.async { self?.consume(data) }
      }
      try child.run()
      try Self.write(Data(sdp.utf8), input.fileHandleForWriting)
    } catch { stop("启动声音助手失败。") }
  }
  nonisolated static func write(_ data: Data, _ file: FileHandle) throws {
    var size = UInt32(data.count).bigEndian
    var packet = Data(bytes: &size, count: 4)
    packet.append(data)
    try file.write(contentsOf: packet)
  }
  func consume(_ data: Data) {
    guard current else { return }
    buf.append(data)
    if buf.count > 131072 {
      stop()
      return
    }
    while let end = buf.firstIndex(of: 10) {
      let line = Data(buf[..<end])
      buf.removeSubrange(...end)
      if requestID != nil && task == nil {
        guard let msg = try? JSONDecoder().decode([String: String].self, from: line),
          let sdp = msg["sdp"]
        else {
          stop("音频应答无效。")
          return
        }
        task = Task { await self.prepare(sdp) }
      } else if let sink = sink, line.starts(with: [77, 32]),
        let bytes = Data(base64Encoded: Data(line.dropFirst(2)))
      {
        do { try sink.receive(bytes) } catch {
          stop("无法解码麦克风。")
          return
        }
      }
    }
  }
  func prepare(_ sdp: String) async {
    guard let id = requestID, current else { return }
    do {
      if kind == "sound" {
        let file = input.fileHandleForWriting
        let source = try SoundSource(
          send: { try Self.write($0, file) },
          failed: { [weak self] in DispatchQueue.main.async { self?.stop("系统声音采集失败。") } })
        sound = source
        if testing { source.testTone() } else { try await source.start() }
      } else {
        sink = try MicSink(test: testing)
      }
      guard current else { return }
      requestID = nil
      expires = Date().addingTimeInterval(15)
      finish(id, Response(sdp:sdp, approved:approved, remember:remember))
    } catch { stop(kind == "sound" ? "无法采集系统声音，请检查 Mac 录屏与系统录音授权。" : "无法启用虚拟麦克风，请检查 Mac 音频设备和驱动。") }
  }
}
