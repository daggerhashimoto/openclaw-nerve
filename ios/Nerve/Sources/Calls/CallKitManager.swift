import AVFoundation
import CallKit
import Foundation
import UserNotifications

private struct ActiveCall {
    let uuid: UUID
    let message: IncomingCall
    var answered: Bool
    var ended: Bool
}

/// Reports incoming agent calls to CallKit, handles Answer and Decline, and
/// opens the web call when the operator answers. Main-thread only: CallKit's
/// provider delegate queue and PushKit's registry queue are both `.main`.
final class CallKitManager: NSObject {
    static let shared = CallKitManager()

    /// Set by the web shell once it exists. Until then an answered call's path
    /// waits in `pendingPath` (the app may have been launched by the call).
    var onOpenPath: ((String) -> Void)?
    /// Ask the page to end its web call when Hang up is tapped in CallKit.
    var onHangup: (() -> Void)?
    /// The answer to "does this phone ring for calls?" may have changed.
    var onRingingChanged: (() -> Void)?

    private let provider: CXProvider
    private var calls: [UUID: ActiveCall] = [:]
    private var timeouts: [UUID: DispatchWorkItem] = [:]
    private var reportedIds: Set<String> = []
    private var pendingPath: String?

    private override init() {
        let configuration = CXProviderConfiguration(localizedName: "Nerve")
        configuration.supportsVideo = false
        configuration.maximumCallGroups = 1
        configuration.maximumCallsPerCallGroup = 1
        configuration.supportedHandleTypes = [.generic]
        configuration.includesCallsInRecents = true
        provider = CXProvider(configuration: configuration)
        super.init()
        provider.setDelegate(self, queue: .main)
    }

    var isRinging: Bool {
        calls.values.contains { !$0.answered && !$0.ended }
    }

    var hasAnsweredCall: Bool {
        calls.values.contains { $0.answered && !$0.ended }
    }

    /// The id of the call that is currently ringing or answered.
    var currentCallId: String? {
        calls.values.first(where: { !$0.ended })?.message.id
    }

    /// Report a pushed call to CallKit. `completion` must run after
    /// `reportNewIncomingCall` has been called; PushKit requires that before
    /// its callback returns.
    func reportIncoming(_ message: IncomingCall, completion: @escaping () -> Void = {}) {
        guard Thread.isMainThread else {
            DispatchQueue.main.async { [weak self] in
                self?.reportIncoming(message, completion: completion)
            }
            return
        }
        guard !reportedIds.contains(message.id) else {
            completion()
            return
        }
        // One call at a time, matching the Android ring and the web call sheet.
        guard !calls.values.contains(where: { !$0.ended }) else {
            completion()
            return
        }

        let uuid = UUID()
        reportedIds.insert(message.id)
        if reportedIds.count > 64 { reportedIds.removeAll() }
        calls[uuid] = ActiveCall(uuid: uuid, message: message, answered: false, ended: false)

        let update = CXCallUpdate()
        update.remoteHandle = CXHandle(type: .generic, value: message.agentName)
        update.localizedCallerName = message.agentName
        update.hasVideo = false
        update.supportsHolding = false
        update.supportsGrouping = false
        update.supportsUngrouping = false
        update.supportsDTMF = false

        provider.reportNewIncomingCall(with: uuid, update: update) { [weak self] error in
            DispatchQueue.main.async {
                guard let self else {
                    completion()
                    return
                }
                if error != nil {
                    self.calls.removeValue(forKey: uuid)
                    self.timeouts.removeValue(forKey: uuid)?.cancel()
                    self.reportedIds.remove(message.id)
                } else {
                    self.scheduleTimeout(for: uuid, deadline: message.localDeadline())
                }
                self.notifyRingingChanged()
                completion()
            }
        }
    }

    /// A `call-ended` push for a call that is still ringing. Best effort: the
    /// server does not send these to iOS today, but a local timeout does.
    func endIfRinging(id: String, notifyMissed: Bool = false) {
        guard let call = calls.values.first(where: { $0.message.id == id && !$0.answered && !$0.ended }) else {
            return
        }
        provider.reportCall(with: call.uuid, endedAt: Date(), reason: .remoteEnded)
        finish(call)
        if notifyMissed && !call.message.isTest {
            MissedCallNotifier.show(agentName: call.message.agentName, reason: call.message.reason)
        }
    }

    /// Stop the ringtone for a call without declining it on the server. The
    /// web call sheet can still answer; CallKit's call UI goes away.
    func silence(id: String?) {
        let call = id == nil
            ? calls.values.first(where: { !$0.answered && !$0.ended })
            : calls.values.first(where: { $0.message.id == id && !$0.answered && !$0.ended })
        guard let call else { return }
        provider.reportCall(with: call.uuid, endedAt: Date(), reason: .remoteEnded)
        finish(call)
    }

    /// The page says its web call ended, or Hang up was tapped in the app.
    func endFromWeb() {
        guard let call = calls.values.first(where: { $0.answered && !$0.ended }) else { return }
        provider.reportCall(with: call.uuid, endedAt: Date(), reason: .remoteEnded)
        finish(call)
    }

    /// An answer path waiting for the web shell (the app was launched by a call).
    func takePendingPath() -> String? {
        defer { pendingPath = nil }
        return pendingPath
    }

    private func openPath(_ path: String) {
        if let onOpenPath {
            onOpenPath(path)
        } else {
            pendingPath = path
        }
    }

    private func scheduleTimeout(for uuid: UUID, deadline: Date) {
        let delay = max(1, deadline.timeIntervalSinceNow)
        let work = DispatchWorkItem { [weak self] in
            self?.timeout(uuid)
        }
        timeouts[uuid] = work
        DispatchQueue.main.asyncAfter(deadline: .now() + delay, execute: work)
    }

    private func timeout(_ uuid: UUID) {
        guard let call = calls[uuid], !call.answered, !call.ended else { return }
        provider.reportCall(with: uuid, endedAt: Date(), reason: .unanswered)
        finish(call)
        if !call.message.isTest {
            MissedCallNotifier.show(agentName: call.message.agentName, reason: call.message.reason)
        }
    }

    private func finish(_ call: ActiveCall) {
        timeouts.removeValue(forKey: call.uuid)?.cancel()
        calls.removeValue(forKey: call.uuid)
        if !hasAnsweredCall {
            AudioSessionManager.shared.endCall()
        }
        notifyRingingChanged()
    }

    private func notifyRingingChanged() {
        onRingingChanged?()
    }

    private func declineOnServer(_ message: IncomingCall) {
        guard let path = message.declinePath, let origin = NerveSettings.shared.origin else { return }
        Task {
            _ = try? await NerveAPI.request(origin: origin, method: "POST", path: path)
        }
    }
}

extension CallKitManager: CXProviderDelegate {
    func providerDidReset(_ provider: CXProvider) {
        for call in calls.values {
            timeouts.removeValue(forKey: call.uuid)?.cancel()
        }
        calls.removeAll()
        AudioSessionManager.shared.endCall()
        notifyRingingChanged()
    }

    func provider(_ provider: CXProvider, perform action: CXAnswerCallAction) {
        guard var call = calls[action.callUUID] else {
            action.fail()
            return
        }
        call.answered = true
        calls[action.callUUID] = call
        timeouts.removeValue(forKey: action.callUUID)?.cancel()
        action.fulfill()
        provider.reportCall(with: action.callUUID, connectedAt: Date())
        AudioSessionManager.shared.beginCall()
        openPath(call.message.answerPath ?? "/")
        notifyRingingChanged()
    }

    func provider(_ provider: CXProvider, perform action: CXEndCallAction) {
        guard let call = calls[action.callUUID] else {
            action.fail()
            return
        }
        action.fulfill()
        if call.answered {
            provider.reportCall(with: action.callUUID, endedAt: Date(), reason: .remoteEnded)
            onHangup?()
        } else {
            provider.reportCall(with: action.callUUID, endedAt: Date(), reason: .declinedElsewhere)
            declineOnServer(call.message)
        }
        finish(call)
    }

    func provider(_ provider: CXProvider, perform action: CXSetMutedCallAction) {
        action.fulfill()
    }

    func provider(_ provider: CXProvider, perform action: CXSetHeldCallAction) {
        action.fulfill()
    }

    func provider(_ provider: CXProvider, didActivate audioSession: AVAudioSession) {
        AudioSessionManager.shared.beginCall()
    }

    func provider(_ provider: CXProvider, didDeactivate audioSession: AVAudioSession) {
        if !hasAnsweredCall {
            AudioSessionManager.shared.endCall()
        }
    }
}

/// A local notification after a call rings out. Notification permission is
/// requested on the setup screen; if it is denied the call simply disappears,
/// as CallKit's Recents already records it.
enum MissedCallNotifier {
    static func show(agentName: String, reason: String) {
        let content = UNMutableNotificationContent()
        content.title = "Missed call from \(agentName)"
        content.body = reason.isEmpty ? "Open Nerve to see why they called." : reason
        content.sound = .default
        let request = UNNotificationRequest(
            identifier: UUID().uuidString,
            content: content,
            trigger: nil
        )
        UNUserNotificationCenter.current().add(request)
    }
}
