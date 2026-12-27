import CoreAudio
import Foundation

// Only target the built-in loudspeaker, even when it is not the default.
// Never write a volume, input, headphone or default-device property.
enum LocalAudio {
  static func address(_ field: AudioObjectPropertySelector, _ scope: AudioObjectPropertyScope)
    -> AudioObjectPropertyAddress
  {
    AudioObjectPropertyAddress(
      mSelector: field, mScope: scope, mElement: kAudioObjectPropertyElementMain)
  }

  static func number(
    _ id: AudioObjectID, _ field: AudioObjectPropertySelector,
    _ scope: AudioObjectPropertyScope = kAudioObjectPropertyScopeGlobal
  ) -> UInt32? {
    var a = address(field, scope)
    var size: UInt32 = 4
    var value: UInt32 = 0
    guard AudioObjectGetPropertyData(id, &a, 0, nil, &size, &value) == noErr else { return nil }
    return value
  }

  static func isSpeaker(transport: UInt32?, source: UInt32?, uid: String) -> Bool {
    guard transport == kAudioDeviceTransportTypeBuiltIn else { return false }
    if let source = source { return source == 0x6973_706b }  // 'ispk', not 'hdpn'
    return uid == "BuiltInSpeakerDevice"
  }

  static func speaker(_ id: AudioDeviceID) -> Bool {
    let transport = number(id, kAudioDevicePropertyTransportType)
    guard transport == kAudioDeviceTransportTypeBuiltIn else { return false }
    var a = address(kAudioDevicePropertyDeviceUID, kAudioObjectPropertyScopeGlobal)
    var uid: Unmanaged<CFString>?
    var size = UInt32(MemoryLayout<CFString>.size)
    guard AudioObjectGetPropertyData(id, &a, 0, nil, &size, &uid) == noErr else { return false }
    return isSpeaker(
      transport: transport,
      source: number(id, kAudioDevicePropertyDataSource, kAudioObjectPropertyScopeOutput),
      uid: uid?.takeRetainedValue() as String? ?? "")
  }

  static func builtIns() -> [AudioDeviceID] {
    let system = AudioObjectID(kAudioObjectSystemObject)
    var a = address(kAudioHardwarePropertyDevices, kAudioObjectPropertyScopeGlobal)
    var size: UInt32 = 0
    guard AudioObjectGetPropertyDataSize(system, &a, 0, nil, &size) == noErr, size > 0 else {
      return []
    }
    var ids = [AudioDeviceID](repeating: 0, count: Int(size) / 4)
    guard AudioObjectGetPropertyData(system, &a, 0, nil, &size, &ids) == noErr else { return [] }
    return ids.filter(speaker)
  }
  static func muted(_ id: AudioDeviceID) -> Bool {
    number(id, kAudioDevicePropertyMute, kAudioObjectPropertyScopeOutput) == 1
  }
  static func mute(_ id: AudioDeviceID) -> Bool {
    if muted(id) { return true }
    var a = address(kAudioDevicePropertyMute, kAudioObjectPropertyScopeOutput)
    var on: UInt32 = 1
    guard speaker(id), AudioObjectSetPropertyData(id, &a, 0, nil, 4, &on) == noErr else {
      return false
    }
    return muted(id)
  }
}

// Desktop authentication and lease renewal are server side. A crashed API
// cannot keep the speaker locked indefinitely. No automatic unmute on exit.
@MainActor final class SpeakerGuard {
  private var leases = [String: TimeInterval]()
  private var listeners = [AudioDeviceID: AudioObjectPropertyListenerBlock]()
  private var lastScan: TimeInterval = 0
  private let simulate: Bool
  var active: Bool { !leases.isEmpty }
  private(set) var confirmed = false
  init(simulate: Bool) {
    self.simulate = simulate
    guard !simulate else{return}
    for selector in [kAudioHardwarePropertyDevices,kAudioHardwarePropertyDefaultOutputDevice] {
      var a=LocalAudio.address(selector,kAudioObjectPropertyScopeGlobal)
      AudioObjectAddPropertyListenerBlock(AudioObjectID(kAudioObjectSystemObject),&a,.main){[weak self] _,_ in
        DispatchQueue.main.async{ self?.tick(scan:true) }
      }
    }
  }
  func update(_ key: String, hold: Bool, now: TimeInterval = ProcessInfo.processInfo.systemUptime) {
    if hold { leases[key] = now + 16 } else { leases.removeValue(forKey: key) }
    tick(now: now, scan: true)
  }
  func tick(now: TimeInterval = ProcessInfo.processInfo.systemUptime, scan: Bool = false) {
    leases = leases.filter { $0.value > now }
    if simulate {
      confirmed = active
      return
    }
    if !active {
      for (id, listener) in listeners {
        var a = LocalAudio.address(kAudioDevicePropertyMute, kAudioObjectPropertyScopeOutput)
        AudioObjectRemovePropertyListenerBlock(id, &a, .main, listener)
      }
      listeners.removeAll()
      confirmed = false
      return
    }
    if scan || now - lastScan >= 1 || listeners.isEmpty {
      lastScan = now
      let ids = Set(LocalAudio.builtIns())
      for (id, listener) in listeners where !ids.contains(id) {
        var a = LocalAudio.address(kAudioDevicePropertyMute, kAudioObjectPropertyScopeOutput)
        AudioObjectRemovePropertyListenerBlock(id, &a, .main, listener)
        listeners[id] = nil
      }
      for id in ids where listeners[id] == nil {
        var a = LocalAudio.address(kAudioDevicePropertyMute, kAudioObjectPropertyScopeOutput)
        let listener: AudioObjectPropertyListenerBlock = { [weak self] _, _ in
          DispatchQueue.main.async { self?.tick() }
        }
        if AudioObjectAddPropertyListenerBlock(id, &a, .main, listener) == noErr {
          listeners[id] = listener
        }
      }
      let states = ids.map(LocalAudio.mute)
      confirmed = !states.isEmpty && states.allSatisfy { $0 } && ids==Set(listeners.keys)
    } else {
      let states = listeners.keys.map(LocalAudio.mute)
      confirmed = confirmed && !states.isEmpty && states.allSatisfy { $0 }
    }
  }
}

// Snapshot the two Core Audio running flags only. No other PID, name, samples,
// process tap, device routing or microphone authorization is involved.
extension LocalAudio {
  @available(macOS 14.2, *)
  static func streamActivity(virtualInput: AudioDeviceID?) -> (input: Bool, output: Bool)? {
    let system = AudioObjectID(kAudioObjectSystemObject)
    var a = address(kAudioHardwarePropertyProcessObjectList, kAudioObjectPropertyScopeGlobal)
    var bytes: UInt32 = 0
    guard AudioObjectGetPropertyDataSize(system, &a, 0, nil, &bytes) == noErr,
      bytes <= 65536, bytes % 4 == 0 else { return nil }
    if bytes == 0 { return (false, false) }
    var objects = [AudioObjectID](repeating: 0, count: Int(bytes) / 4)
    guard AudioObjectGetPropertyData(system, &a, 0, nil, &bytes, &objects) == noErr else {
      return nil
    }
    // Suppress the helper's own audio tap and virtual microphone stream.
    var own: AudioObjectID = kAudioObjectUnknown
    var mine = getpid()
    var len = UInt32(MemoryLayout<AudioObjectID>.size)
    var selector = address(kAudioHardwarePropertyTranslatePIDToProcessObject, kAudioObjectPropertyScopeGlobal)
    _ = AudioObjectGetPropertyData(system, &selector, UInt32(MemoryLayout<pid_t>.size), &mine, &len, &own)
    // An app can own duplex devices while only playing a video. Require
    // a running input endpoint and a matching input process on that endpoint.
    let receiving = virtualInput.flatMap { number($0, kAudioDevicePropertyDeviceIsRunningSomewhere) } == 1
    var input = false, output = false
    for obj in objects.prefix(Int(bytes) / 4) where obj != own {
      if !input, receiving, let mic = virtualInput,
        number(obj, kAudioProcessPropertyIsRunningInput) == 1 {
        var devices = address(kAudioProcessPropertyDevices, kAudioObjectPropertyScopeGlobal)
        var size: UInt32 = 0
        if AudioObjectGetPropertyDataSize(obj, &devices, 0, nil, &size) == noErr,
           size > 0, size <= 16384, size % 4 == 0 {
          var ids = [AudioDeviceID](repeating: 0, count: Int(size) / 4)
          if AudioObjectGetPropertyData(obj, &devices, 0, nil, &size, &ids) == noErr {
            input = ids.prefix(Int(size) / 4).contains(mic)
          }
        }
      }
      output = output || number(obj, kAudioProcessPropertyIsRunningOutput) == 1
      if input && output { break }
    }
    return (input, output)
  }
}
