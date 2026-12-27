import AVFoundation
import CoreAudio
import Foundation

// Both lookups use stable UIDs. Never create an output session on the
// system default, and never fall back to a speaker if the plug-in is absent.
enum MicHardware {
  static let micUID = "dev.local.mininas.Microphone"
  static let feedUID = micUID + ".Feed"
  static let system = AudioObjectID(kAudioObjectSystemObject)
  static func lookup(_ uid: String) -> AudioDeviceID? {
    var key: CFString = uid as CFString
    var a = LocalAudio.address(
      kAudioHardwarePropertyTranslateUIDToDevice, kAudioObjectPropertyScopeGlobal)
    var id: AudioDeviceID = 0
    var size: UInt32 = 4
    let rc = withUnsafePointer(to: &key) { ptr in
      AudioObjectGetPropertyData(system, &a, UInt32(MemoryLayout<CFString>.size), ptr, &size, &id)
    }
    return rc == 0 && id != 0 ? id : nil
  }
  static func uid(_ device: AudioDeviceID) -> String? {
    var a = LocalAudio.address(kAudioDevicePropertyDeviceUID, kAudioObjectPropertyScopeGlobal)
    var value: Unmanaged<CFString>?
    var size = UInt32(MemoryLayout<CFString>.size)
    guard AudioObjectGetPropertyData(device, &a, 0, nil, &size, &value) == noErr else { return nil }
    return value?.takeRetainedValue() as String?
  }
  static var current: AudioDeviceID? {
    LocalAudio.number(system, kAudioHardwarePropertyDefaultInputDevice)
  }
  static func choose(_ device: AudioDeviceID) -> Bool {
    guard
      LocalAudio.number(
        device, kAudioDevicePropertyDeviceCanBeDefaultDevice, kAudioObjectPropertyScopeInput) == 1
    else { return false }
    var id = device
    var a = LocalAudio.address(
      kAudioHardwarePropertyDefaultInputDevice, kAudioObjectPropertyScopeGlobal)
    guard AudioObjectSetPropertyData(system, &a, 0, nil, 4, &id) == noErr else { return false }
    // The hardware changes asynchronously. audioAlive reports actual selection.
    // Never block the main run loop polling for the property notification.
    return true
  }
}

// A single producer on the decoder thread, a non-blocking consumer on the
// audio thread. Silence on underrun. Discard a stale backlog instead of
// letting input lag grow unbounded.
private final class MicFIFO: @unchecked Sendable {
  private let lock = NSLock()
  private let capacity = 7680
  private var samples = [Float](repeating: 0, count: 7680)
  private var read = 0, write = 0
  private var primed = false
  func push(_ pcm: AVAudioPCMBuffer) {
    let n = Int(pcm.frameLength)
    guard let channels = pcm.floatChannelData, n <= capacity, n > 0 else { return }
    lock.lock()
    defer { lock.unlock() }
    if write - read + n > capacity {
      read = write
      primed = false
    }
    for i in 0..<n {
      samples[write % capacity] = 0.5 * (channels[0][i] + channels[1][i])
      write += 1
    }
    if write - read >= 1920 { primed = true }
  }
  func render(_ buffer: UnsafeMutablePointer<AudioBufferList>) {
    let b = buffer.pointee.mBuffers
    guard let raw = b.mData else { return }
    memset(raw, 0, Int(b.mDataByteSize))
    guard buffer.pointee.mNumberBuffers == 1, b.mNumberChannels == 1, lock.try() else { return }
    defer { lock.unlock() }
    guard primed else { return }
    let n = Int(b.mDataByteSize) / 4
    let p = raw.assumingMemoryBound(to: Float.self)
    for i in 0..<min(n, write - read) {
      p[i] = samples[read % capacity]
      read += 1
    }
    if read == write { primed = false }
  }
}
final class MicRoute {
  private let fifo = MicFIFO()
  private var writer: AudioDeviceIOProcID?
  private var feed: AudioDeviceID = 0
  private(set) var input: AudioDeviceID = 0
  private var previous: String?
  private static var recovery:URL { base.appendingPathComponent("bin/mic-restore") }
  static func recover(){
    guard let prior=try? String(contentsOf:recovery,encoding:.utf8),
      let active=MicHardware.current,active != 0 else{return}
    if active==MicHardware.lookup(MicHardware.micUID) {
      guard let old=MicHardware.lookup(prior), MicHardware.choose(old) else{return}
    }
    try? FileManager.default.removeItem(at:recovery)
  }
  var selected: Bool { input != 0 && MicHardware.current == input }
  func start() throws {
    guard let incoming = MicHardware.lookup(MicHardware.micUID),
      let outgoing = MicHardware.lookup(MicHardware.feedUID),
      MicHardware.uid(incoming) == MicHardware.micUID,
      MicHardware.uid(outgoing) == MicHardware.feedUID,
      LocalAudio.number(outgoing, kAudioDevicePropertyIsHidden) == 1
    else { throw MediaError.failed }
    input = incoming
    feed = outgoing
    let queue = fifo
    let err = AudioDeviceCreateIOProcIDWithBlock(&writer, feed, nil) { _, _, _, out, _ in
      queue.render(out)
    }
    guard err == noErr, let writer = writer, AudioDeviceStart(feed, writer) == noErr else {
      stop()
      throw MediaError.failed
    }
    if let old=MicHardware.current, old != 0, old != incoming {
      guard let uid=MicHardware.uid(old) else{stop();throw MediaError.failed}
      do {try Data(uid.utf8).write(to:Self.recovery,options:.atomic)}
      catch {stop();throw MediaError.failed}
      previous = uid
      guard MicHardware.choose(incoming) else {
        stop()
        throw MediaError.failed
      }
    }
  }
  func send(_ pcm: AVAudioPCMBuffer) { fifo.push(pcm) }
  func stop() {
    if let writer = writer {
      AudioDeviceStop(feed, writer)
      AudioDeviceDestroyIOProcID(feed, writer)
      self.writer = nil
    }
    if selected, let previous = previous, let restore = MicHardware.lookup(previous),
      MicHardware.uid(restore) == previous
    {
      if MicHardware.choose(restore){try? FileManager.default.removeItem(at:Self.recovery)}
    }
    previous = nil
    input = 0
    feed = 0
  }
  deinit { stop() }
}
