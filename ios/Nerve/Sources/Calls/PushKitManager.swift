import Foundation
import PushKit

/// Owns the PushKit registry. A VoIP push wakes the app, is decrypted with the
/// installation key, and is reported to CallKit before the push callback
/// returns (Apple terminates apps that do not).
final class PushKitManager: NSObject {
    static let shared = PushKitManager()

    private var registry: PKPushRegistry?

    func start() {
        #if targetEnvironment(simulator)
        // PushKit has no tokens on the simulator; the setup screen stays on
        // "waiting for Apple's push token" instead of failing.
        return
        #else
        guard registry == nil else { return }
        let registry = PKPushRegistry(queue: .main)
        registry.delegate = self
        registry.desiredPushTypes = [.voIP]
        self.registry = registry
        #endif
    }
}

extension PushKitManager: PKPushRegistryDelegate {
    func pushRegistry(_ registry: PKPushRegistry, didUpdate credentials: PKPushCredentials, for type: PKPushType) {
        let token = credentials.token.map { String(format: "%02x", $0) }.joined()
        guard !token.isEmpty else { return }
        NerveSettings.shared.voipToken = token
        Task { @MainActor in
            PushRegistrar.shared.refresh(force: true)
        }
    }

    func pushRegistry(_ registry: PKPushRegistry, didInvalidatePushTokenFor type: PKPushType) {
        NerveSettings.shared.voipToken = nil
        Task { @MainActor in
            PushRegistrar.shared.refresh(force: true)
        }
    }

    func pushRegistry(
        _ registry: PKPushRegistry,
        didReceiveIncomingPushWith payload: PKPushPayload,
        for type: PKPushType,
        completion: @escaping () -> Void
    ) {
        // The registry was created with `.main`, so this callback is on main.
        let data = payload.dictionaryPayload.reduce(into: [String: String]()) { result, entry in
            if let key = entry.key as? String, let value = entry.value as? String {
                result[key] = value
            }
        }
        let settings = NerveSettings.shared
        guard let message = CallMessage.open(data: data, deviceId: settings.deviceId, key: settings.payloadKey) else {
            completion()
            return
        }
        switch message {
        case .incoming(let call):
            CallKitManager.shared.reportIncoming(call, completion: completion)
        case .ended(let ended):
            CallKitManager.shared.endIfRinging(id: ended.id, notifyMissed: ended.wasMissed)
            completion()
        }
    }
}
