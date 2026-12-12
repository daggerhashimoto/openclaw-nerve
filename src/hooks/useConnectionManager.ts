/**
 * useConnectionManager - Handles gateway connection lifecycle
 *
 * Extracted from App.tsx to separate connection concerns from layout.
 * Manages auto-connect on mount and reconnect logic.
 *
 * On first load, if no session config exists, fetches /api/connect-defaults
 * from the server to pre-fill (and auto-connect with) the configured gateway
 * URL and token. This bridges the server-side .env config to the browser.
 *
 * The connect dialog starts closed, so a load that connects by itself never
 * shows the form. It opens when there is nothing to connect to by itself, or
 * when that connect fails.
 */
import { useState, useCallback, useEffect, useRef } from 'react';
import { useGateway, loadConfig, saveConfig } from '@/contexts/GatewayContext';
import { DEFAULT_GATEWAY_WS } from '@/lib/constants';
import { areGatewayUrlsEquivalent } from '@/lib/gatewayUrls';
import { reconnectDelayMs } from '@/hooks/useWebSocket';

export interface ConnectionManagerState {
  dialogOpen: boolean;
  setDialogOpen: (open: boolean) => void;
  editableUrl: string;
  setEditableUrl: (url: string) => void;
  officialUrl: string | null;
  editableToken: string;
  setEditableToken: (token: string) => void;
  handleConnect: (url: string, token: string) => Promise<void>;
  handleReconnect: () => Promise<void>;
  /** Stop retrying the automatic connect (the operator is editing the form). */
  cancelAutoConnect: () => void;
  serverSideAuth: boolean;
}

/** Create an AbortSignal that times out after `ms` milliseconds. */
function timeoutSignal(ms: number): AbortSignal {
  // AbortSignal.timeout() not supported in Safari <16.4
  if (typeof AbortSignal.timeout === 'function') return AbortSignal.timeout(ms);
  const controller = new AbortController();
  setTimeout(() => controller.abort(), ms);
  return controller.signal;
}

/** Fetch gateway connection defaults from the Nerve server. */
async function fetchConnectDefaults(signal: AbortSignal): Promise<{ wsUrl: string; token: string | null; authEnabled?: boolean; serverSideAuth?: boolean } | null> {
  try {
    const resp = await fetch('/api/connect-defaults', { signal });
    if (!resp.ok) return null;
    return await resp.json();
  } catch {
    return null;
  }
}

export function useConnectionManager(): ConnectionManagerState {
  const { connectionState, connect, disconnect } = useGateway();

  const [dialogOpen, setDialogOpen] = useState(false);

  // Editable connection settings (local state for settings drawer)
  // Lazy initializers avoid re-parsing sessionStorage on every render
  const [editableUrl, setEditableUrl] = useState(() => loadConfig().url || DEFAULT_GATEWAY_WS);
  const [editableToken, setEditableToken] = useState(() => loadConfig().token || '');
  const [serverSideAuth, setServerSideAuth] = useState(false);
  const [officialUrl, setOfficialUrl] = useState<string | null>(null);

  // Track if we've attempted auto-connect to avoid re-running
  const autoConnectAttempted = useRef(false);

  // The automatic connect to the official gateway retries while it fails. The
  // generation says which run is current, so a cancel also silences a run whose
  // attempt is still in flight.
  const autoConnectGenRef = useRef(0);
  const autoRetryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  /** Stop retrying the automatic connect: the operator took over, or the page is going away. */
  const cancelAutoConnect = useCallback(() => {
    autoConnectGenRef.current++;
    if (autoRetryTimerRef.current) {
      clearTimeout(autoRetryTimerRef.current);
      autoRetryTimerRef.current = null;
    }
  }, []);

  // Unmounting ends the retrying too. It is a flag and not a cancel, so the replay
  // of this effect under StrictMode does not cancel a run that has not begun yet.
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (autoRetryTimerRef.current) {
        clearTimeout(autoRetryTimerRef.current);
        autoRetryTimerRef.current = null;
      }
    };
  }, []);

  /** Connect to the gateway, save config, and close the dialog. */
  const connectAndClose = useCallback(async (url: string, token: string) => {
    saveConfig(url, token);
    await connect(url, token);
    setDialogOpen(false);
  }, [connect]);

  /** The operator's own connect (the dialog's button); it ends any automatic retry. */
  const handleConnect = useCallback(async (url: string, token: string) => {
    cancelAutoConnect();
    await connectAndClose(url, token);
  }, [cancelAutoConnect, connectAndClose]);

  /**
   * Connect to the official gateway on the operator's behalf. When it fails the
   * connect form opens (with the error) and stays up, and the attempt repeats on
   * the same backoff as a reconnect until it connects or the operator takes over,
   * so Nerve comes up on its own once the gateway is back.
   */
  const startAutoConnect = useCallback((url: string) => {
    cancelAutoConnect();
    const gen = autoConnectGenRef.current;
    let attempt = 0;
    const tryConnect = () => {
      autoRetryTimerRef.current = null;
      connectAndClose(url, '').catch(() => {
        if (gen !== autoConnectGenRef.current || !mountedRef.current) return;
        setDialogOpen(true);
        autoRetryTimerRef.current = setTimeout(tryConnect, reconnectDelayMs(++attempt));
      });
    };
    tryConnect();
  }, [cancelAutoConnect, connectAndClose]);

  // Fetch server defaults (async, can't run in initializer)
  useEffect(() => {
    if (autoConnectAttempted.current) return;
    autoConnectAttempted.current = true;

    const saved = loadConfig();

    // An operator who edits the form before the defaults arrive has taken over:
    // the answer must not start an automatic connect over their typing.
    const genBeforeDefaults = autoConnectGenRef.current;

    const stillAutomatic = () => mountedRef.current && genBeforeDefaults === autoConnectGenRef.current;
    async function loadDefaults() {
      const deadline = timeoutSignal(3000);
      let defaults = await fetchConnectDefaults(deadline);
      // A slow first load can time out before the socket retry loop even starts.
      // Keep manual connection available while giving this read one longer attempt.
      if (!defaults && deadline.aborted && stillAutomatic()) {
        setDialogOpen(true);
        defaults = await fetchConnectDefaults(timeoutSignal(12_000));
        if (!stillAutomatic()) return;
      }
      if (!mountedRef.current) return;
      const isServerSideAuth = defaults?.serverSideAuth ?? false;
      setServerSideAuth(isServerSideAuth);

      const savedUrl = saved.url?.trim();
      const officialWsUrl = defaults?.wsUrl?.trim();
      const savedMatchesOfficial = areGatewayUrlsEquivalent(savedUrl, officialWsUrl);

      if (officialWsUrl) {
        setOfficialUrl(officialWsUrl);
        // Treat the server-provided gateway as the authoritative default UI target.
        // This lets fresh installs and env-driven reconfiguration win over stale
        // browser storage, while still avoiding an automatic reconnect to a truly
        // different gateway unless the user explicitly confirms by connecting.
        setEditableUrl(officialWsUrl);
      }

      // Only override editableToken if it's currently empty
      if (!saved.token && defaults?.token) {
        setEditableToken(defaults.token);
      }

      if (isServerSideAuth && officialWsUrl) {
        setEditableToken('');
      }

      // Auto-connect if server-side auth is supported and the saved gateway is
      // either empty or the same official gateway under a loopback alias.
      if (
        isServerSideAuth &&
        officialWsUrl &&
        (!savedUrl || savedMatchesOfficial) &&
        stillAutomatic()
      ) {
        startAutoConnect(officialWsUrl);
      } else {
        // Nothing to connect to by itself: the form is how the operator connects.
        setDialogOpen(true);
      }
    }
    void loadDefaults();
  }, [startAutoConnect]);

  const handleReconnect = useCallback(async () => {
    // Don't start a second connect over one in flight. A socket that is reconnecting
    // may be retrying a gateway that moved: this applies the new URL or token.
    if (connectionState === 'connecting') {
      return;
    }
    cancelAutoConnect();

    const isOfficialUrl = areGatewayUrlsEquivalent(editableUrl, officialUrl);
    if (editableUrl && (editableToken || (serverSideAuth && isOfficialUrl))) {
      // Force empty token if server side auth is active for this URL
      const token = serverSideAuth && isOfficialUrl ? '' : editableToken;
      if (token !== editableToken) {
        setEditableToken('');
      }
      const targetUrl = isOfficialUrl && officialUrl ? officialUrl.trim() : editableUrl.trim();
      if (targetUrl !== editableUrl) {
        setEditableUrl(targetUrl);
      }

      // Save the new config first
      saveConfig(targetUrl, token);
      // Disconnect cleanly, then reconnect
      disconnect();
      // Small delay to ensure clean disconnect
      await new Promise(r => setTimeout(r, 100));
      try {
        await connect(targetUrl, token);
      } catch {
        // Connection failed - don't loop, just stay disconnected
      }
    } else {
      setDialogOpen(true);
    }
  }, [cancelAutoConnect, connect, disconnect, editableUrl, editableToken, connectionState, serverSideAuth, officialUrl]);

  return {
    dialogOpen,
    setDialogOpen,
    editableUrl,
    setEditableUrl,
    officialUrl,
    editableToken,
    setEditableToken,
    handleConnect,
    handleReconnect,
    cancelAutoConnect,
    serverSideAuth,
  };
}
