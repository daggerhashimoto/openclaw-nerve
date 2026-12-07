import AVFoundation
import Foundation

/// Keeps the audio session alive while a Nerve call holds the microphone, and
/// switches between the earpiece and the loudspeaker. CallKit activates and
/// deactivates the session for an answered incoming call; this also covers a
/// voice call started inside the web UI without an incoming CallKit call.
final class AudioSessionManager {
    static let shared = AudioSessionManager()

    private(set) var speaker = false

    private init() {}

    func beginCall() {
        configure()
        do {
            try AVAudioSession.sharedInstance().setActive(true, options: [])
        } catch {
            // WebRTC activates the session on its own; keep the route choice.
        }
        setSpeaker(speaker)
    }

    func endCall() {
        do {
            try AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
        } catch {
            // Session may already be inactive.
        }
        speaker = false
    }

    func setSpeaker(_ on: Bool) {
        speaker = on
        do {
            try AVAudioSession.sharedInstance().overrideOutputAudioPort(on ? .speaker : .none)
        } catch {
            speaker = false
        }
    }

    private func configure() {
        let session = AVAudioSession.sharedInstance()
        do {
            try session.setCategory(
                .playAndRecord,
                mode: .voiceChat,
                options: [.allowBluetooth, .allowBluetoothA2DP, .allowAirPlay, .duckOthers]
            )
        } catch {
            // Keep whatever category WebRTC set.
        }
    }
}
