import CoreAudio
// Policy and session tests only. No audio input, output or device mutation.
import Foundation

@main struct SpeakerTests {
  @MainActor static func main() {
    let builtIn = kAudioDeviceTransportTypeBuiltIn
    precondition(LocalAudio.isSpeaker(transport: builtIn, source: 0x6973_706b, uid: ""))
    precondition(LocalAudio.isSpeaker(transport: builtIn, source: nil, uid: "BuiltInSpeakerDevice"))
    precondition(
      !LocalAudio.isSpeaker(transport: builtIn, source: 0x6864_706e, uid: "BuiltInSpeakerDevice"))
    precondition(
      !LocalAudio.isSpeaker(transport: kAudioDeviceTransportTypeUSB, source: 0x6973_706b, uid: ""))
    precondition(!LocalAudio.isSpeaker(transport: builtIn, source: nil, uid: "Unknown"))
    let guardState = SpeakerGuard(simulate: true)
    precondition(!guardState.active)
    guardState.update("a", hold: true, now: 0)
    guardState.update("b", hold: true, now: 1)
    guardState.update("a", hold: false, now: 2)
    precondition(guardState.active)
    guardState.update("b", hold: true, now: 9)
    guardState.tick(now: 23)
    precondition(guardState.active)
    guardState.tick(now: 26)
    precondition(!guardState.active)
    print("Speaker filtering, multi-viewer and lease expiry passed")
  }
}
