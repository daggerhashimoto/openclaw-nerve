/**
 * main.tsx — Nerve application entry point.
 *
 * Mounts the React root and wraps the app in ErrorBoundary → StrictMode → AuthGate.
 * The auth gate checks `/api/auth/status` before rendering the main app.
 * When auth is disabled or the user is authenticated, the app renders normally.
 * When auth is enabled and the user is unauthenticated, the login page is shown.
 */
import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import './index.css'
import { ErrorBoundary } from '@/components/ErrorBoundary'
import { AuthGate } from '@/features/auth'
import { BackNavigationProvider } from '@/pwa/BackNavigationProvider'
import { loadPlexFonts } from '@/lib/fonts'
import { applyTheme, loadStoredTheme } from '@/lib/themes'
import { initInstallPrompt } from '@/pwa/install'
import { registerServiceWorker } from '@/pwa/register'
import { declareAndroidCallLifecycle } from '@/features/voice-call/androidAudioRoute'
import { watchNativeRinging } from '@/features/calls/nativeRing'

// Apply the stored theme before anything renders: the login page sits outside
// SettingsProvider, and the first frame should already be in the operator's theme.
applyTheme(loadStoredTheme())
loadPlexFonts()

// Capture beforeinstallprompt from the first paint and register the production
// service worker (a no-op in dev and tests). See docs/PWA.md.
initInstallPrompt()
registerServiceWorker()

// Inside the Android app: tell it this page reports its calls itself, so dictating
// with the microphone doesn't start an in-call notification. See docs/ANDROID-APP.md.
declareAndroidCallLifecycle()
// And ask whether the app rings for calls itself, so an incoming call doesn't ring twice.
watchNativeRinging()

const root = createRoot(document.getElementById('root')!)

if (window.location.pathname === '/parts') {
  // Every part of the design in every state, for people who build Nerve. A chunk of its own that
  // nothing in the app links to, and it reads no data.
  void import('@/parts/PartsPage').then(({ PartsPage }) => root.render(<PartsPage />))
} else {
  root.render(
    <ErrorBoundary>
      <StrictMode>
        <BackNavigationProvider>
          <AuthGate />
        </BackNavigationProvider>
      </StrictMode>
    </ErrorBoundary>,
  )
}
