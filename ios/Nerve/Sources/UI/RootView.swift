import SwiftUI

struct RootView: View {
    @AppStorage("origin") private var origin = ""
    @AppStorage("setup_seen") private var setupSeen = false

    var body: some View {
        Group {
            if origin.isEmpty || !setupSeen {
                SetupView(presentedModally: false, onDone: {})
            } else {
                WebShellView(origin: origin)
            }
        }
        .onAppear {
            PushKitManager.shared.start()
            CookieWatcher.shared.start()
            Task { @MainActor in
                PushRegistrar.shared.refresh()
            }
        }
        .onChange(of: origin) { _ in
            Task { @MainActor in
                PushRegistrar.shared.refresh(force: true)
            }
        }
        .tint(.nerveOrange)
    }
}
