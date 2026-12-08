import AVFoundation
import CallKit
import Foundation
import UserNotifications

private struct ActiveCall {
    let uuid: UUID
    let message: IncomingCall
    var answered: Bool
    var ended: Bool
    /// The page reported its web call active after Answer. Until then the
    /// call is in its answer handoff: the answer navigation and the answered
    /// page's bootstrap `call-active=false` come first and must not end it.
    var webCallStarted = false
}

/// A `CXSetMutedCallAction` this app requested to mirror a mute made on the
/// page, waiting for CallKit to perform it.
private struct MirroredMute {
    let token: UUID
    let callUUID: UUID
    let muted: Bool
}

/// Reports incoming agent calls to CallKit, handles Answer and Decline, and
/// opens the web call when the operator answers. Main-thread only: CallKit's
/// provider delegate queue and PushKit's registry queue are both `.main`.
final class CallKitManager: NSObject {
    static let shared = CallKitManager()

    /// The caller name for a VoIP push that is reported only to be ended:
    /// one this phone could not open or validate names no agent.
    static let genericCallerName = "Nerve"
    /// How long an answered call may wait for its web call to start before
    /// CallKit's call is ended (the page never loaded, or the answer failed).
    private static let answerHandoffLimit: TimeInterval = 60

    /// Set by the web shell once it exists. Until then an answered call's path
    /// waits in `pendingPath` (the app may have been launched by the call).
    var onOpenPath: ((String) -> Void)?
    /// Ask the page to end its web call when Hang up is tapped in CallKit.
    var onHangup: (() -> Void)?
    /// Ask the page to mute or unmute its web call (Mute in CallKit). The
    /// handler reports whether the page applied the requested state.
    var onSetMuted: ((Bool, @escaping (Bool) -> Void) -> Void)?
    /// The answer to "does this phone ring for calls?" may have changed.
    var onRingingChanged: (() -> Void)?

    private let provider: CXProvider
    private let callController = CXCallController()
    /// Oldest first. CallKit performs requested actions in order.
    private var mirroredMutes: [MirroredMute] = []
    private var calls: [UUID: ActiveCall] = [:]
    private var timeouts: [UUID: DispatchWorkItem] = [:]
    private var reportedIds: Set<String> = []
    private var pendingPath: String?

    private override init() {
        let configuration = CXProviderConfiguration()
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
        // PushKit still needs a CallKit report for a push that must not ring.
        guard !reportedIds.contains(message.id) else {
            reportAndEnd(callerName: message.agentName, reason: .remoteEnded, completion: completion)
            return
        }
        // One call at a time, matching the Android ring and the web call sheet.
        guard !calls.values.contains(where: { !$0.ended }) else {
            reportAndEnd(callerName: message.agentName, reason: .unanswered, completion: completion)
            return
        }

        let uuid = UUID()
        reportedIds.insert(message.id)
        if reportedIds.count > 64 { reportedIds.removeAll() }
        calls[uuid] = ActiveCall(uuid: uuid, message: message, answered: false, ended: false)

        provider.reportNewIncomingCall(with: uuid, update: callUpdate(callerName: message.agentName)) { [weak self] error in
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

    /// Report a VoIP push that must not ring to CallKit and end it at once:
    /// a second call while one is up, a repeated push, or a payload this phone
    /// cannot open or validate. PushKit requires a CallKit report for every
    /// VoIP push; an app that completes one without reporting is terminated,
    /// and repeated misses can stop its VoIP pushes. `completion` runs after
    /// `reportNewIncomingCall` has answered.
    func reportAndEnd(callerName: String, reason: CXCallEndedReason, completion: @escaping () -> Void = {}) {
        guard Thread.isMainThread else {
            DispatchQueue.main.async { [weak self] in
                self?.reportAndEnd(callerName: callerName, reason: reason, completion: completion)
            }
            return
        }
        let uuid = UUID()
        let provider = self.provider
        provider.reportNewIncomingCall(with: uuid, update: callUpdate(callerName: callerName)) { error in
            DispatchQueue.main.async {
                if error == nil {
                    provider.reportCall(with: uuid, endedAt: Date(), reason: reason)
                }
                completion()
            }
        }
    }

    /// The page says its web call is up. An answered call leaves its answer
    /// handoff: from now on the web call ending ends the CallKit call too.
    func webCallDidStart() {
        for call in calls.values where call.answered && !call.ended && !call.webCallStarted {
            calls[call.uuid]?.webCallStarted = true
            timeouts.removeValue(forKey: call.uuid)?.cancel()
        }
    }

    /// The page's own Mute button muted or unmuted the web call. Ask CallKit to
    /// show the same state on the system call screen. The resulting
    /// `CXSetMutedCallAction` is only fulfilled when it arrives, never sent
    /// back to the page: the page is already in that state. Nothing to do when
    /// CallKit has no answered call (a call started from the page).
    func webCallMuteChanged(_ muted: Bool) {
        guard Thread.isMainThread else {
            DispatchQueue.main.async { [weak self] in
                self?.webCallMuteChanged(muted)
            }
            return
        }
        guard let call = calls.values.first(where: { $0.answered && !$0.ended }) else { return }
        let entry = MirroredMute(token: UUID(), callUUID: call.uuid, muted: muted)
        mirroredMutes.append(entry)
        let action = CXSetMutedCallAction(call: call.uuid, muted: muted)
        callController.request(CXTransaction(action: action)) { [weak self] error in
            guard error != nil else { return }
            // Rejected, so CallKit will never perform it.
            DispatchQueue.main.async {
                self?.mirroredMutes.removeAll { $0.token == entry.token }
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

    /// The page says its web call ended, or the page navigated away from an
    /// established web call. A call still in its answer handoff is kept: the
    /// answer navigation and the new page's bootstrap `call-active=false`
    /// come before its web call starts.
    func endFromWeb() {
        guard let call = calls.values.first(where: { $0.answered && !$0.ended && $0.webCallStarted }) else { return }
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

    private func callUpdate(callerName: String) -> CXCallUpdate {
        let update = CXCallUpdate()
        update.remoteHandle = CXHandle(type: .generic, value: callerName)
        update.localizedCallerName = callerName
        update.hasVideo = false
        update.supportsHolding = false
        update.supportsGrouping = false
        update.supportsUngrouping = false
        update.supportsDTMF = false
        return update
    }

    private func scheduleHandoffTimeout(for uuid: UUID) {
        let work = DispatchWorkItem { [weak self] in
            self?.handoffTimedOut(uuid)
        }
        timeouts[uuid] = work
        DispatchQueue.main.asyncAfter(deadline: .now() + Self.answerHandoffLimit, execute: work)
    }

    private func handoffTimedOut(_ uuid: UUID) {
        guard let call = calls[uuid], call.answered, !call.ended, !call.webCallStarted else { return }
        provider.reportCall(with: uuid, endedAt: Date(), reason: .failed)
        finish(call)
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
        mirroredMutes.removeAll { $0.callUUID == call.uuid }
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
        mirroredMutes.removeAll()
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
        AudioSessionManager.shared.beginCall()
        scheduleHandoffTimeout(for: action.callUUID)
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
        guard calls[action.callUUID]?.answered == true else {
            action.fail()
            return
        }
        // This app requested it to mirror a mute made on the page: the page is
        // already in that state, so only the system call screen changes.
        if let index = mirroredMutes.firstIndex(where: { $0.callUUID == action.callUUID && $0.muted == action.isMuted }) {
            mirroredMutes.remove(at: index)
            action.fulfill()
            return
        }
        // Mute in the system call screen. The microphone belongs to the web
        // call; only the page can mute it, and it does not post this back.
        guard let onSetMuted else {
            action.fail()
            return
        }
        onSetMuted(action.isMuted) { applied in
            if applied {
                action.fulfill()
            } else {
                action.fail()
            }
        }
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
