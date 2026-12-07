import SwiftUI
import UIKit

struct WebShellView: View {
    let origin: String
    @StateObject private var model = WebShellModel()
    @State private var showSetup = false

    var body: some View {
        ZStack(alignment: .topTrailing) {
            WebShellRepresentable(origin: origin, model: model)
                .ignoresSafeArea()

            if let error = model.error {
                ErrorPanel(
                    message: error,
                    retry: { model.retry() },
                    setup: { showSetup = true }
                )
                .transition(.opacity)
            }

            Button {
                showSetup = true
            } label: {
                Image(systemName: "gearshape.fill")
                    .font(.system(size: 15, weight: .semibold))
                    .foregroundStyle(.primary)
                    .frame(width: 36, height: 36)
                    .background(.ultraThinMaterial, in: Circle())
            }
            .padding(.top, 8)
            .padding(.trailing, 12)
            .accessibilityLabel("Call setup")
        }
        .sheet(isPresented: $showSetup) {
            SetupView(presentedModally: true, onDone: { showSetup = false })
        }
        .onAppear {
            PushKitManager.shared.start()
            CookieWatcher.shared.start()
            Task { @MainActor in
                PushRegistrar.shared.refresh()
            }
        }
    }
}

private struct WebShellRepresentable: UIViewControllerRepresentable {
    let origin: String
    let model: WebShellModel

    func makeUIViewController(context: Context) -> WebShellController {
        let controller = WebShellController(origin: origin, model: model)
        model.attach(controller)
        return controller
    }

    func updateUIViewController(_ uiViewController: WebShellController, context: Context) {
        uiViewController.setOrigin(origin)
    }
}

private struct ErrorPanel: View {
    let message: String
    let retry: () -> Void
    let setup: () -> Void

    var body: some View {
        VStack(spacing: 14) {
            Image(systemName: "wifi.exclamationmark")
                .font(.system(size: 34, weight: .light))
                .foregroundStyle(Color.nerveOrange)
            Text("Can't reach Nerve")
                .font(.headline)
            Text(message)
                .font(.subheadline)
                .foregroundStyle(.secondary)
                .multilineTextAlignment(.center)
            HStack(spacing: 10) {
                Button("Try again", action: retry)
                    .buttonStyle(.borderedProminent)
                Button("Open Tailscale", action: openTailscale)
                    .buttonStyle(.bordered)
            }
            Button("Call setup", action: setup)
                .font(.footnote)
                .foregroundStyle(.secondary)
        }
        .padding(22)
        .frame(maxWidth: 350)
        .background(.regularMaterial, in: RoundedRectangle(cornerRadius: 22, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 22, style: .continuous)
                .stroke(Color.primary.opacity(0.08), lineWidth: 1)
        )
        .shadow(color: .black.opacity(0.18), radius: 24, y: 10)
        .padding(24)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(Color.black.opacity(0.2).ignoresSafeArea())
    }

    private func openTailscale() {
        guard let app = URL(string: "tailscale://") else { return }
        UIApplication.shared.open(app, options: [:]) { opened in
            guard !opened, let store = URL(string: "https://apps.apple.com/app/tailscale/id1470499037") else { return }
            UIApplication.shared.open(store, options: [:], completionHandler: nil)
        }
    }
}
