import { useState, useEffect } from 'react';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Pane } from '@/components/ui/Pane';
import NerveLogo from '@/components/NerveLogo';
import { areGatewayUrlsEquivalent } from '@/lib/gatewayUrls';

interface ConnectDialogProps {
  open: boolean;
  onConnect: (url: string, token: string) => Promise<void>;
  error: string;
  defaultUrl: string;
  defaultToken?: string;
  officialUrl?: string | null;
  serverSideAuth?: boolean;
  /** Called when the operator edits the URL or token, so an automatic retry does not connect over their typing. */
  onEdit?: () => void;
}

/** Initial connection dialog for entering the gateway URL and token. */
export function ConnectDialog({
  open,
  onConnect,
  error,
  defaultUrl,
  defaultToken = '',
  officialUrl,
  serverSideAuth,
  onEdit,
}: ConnectDialogProps) {
  const [url, setUrl] = useState(defaultUrl);
  const [token, setToken] = useState(defaultToken);
  const [connecting, setConnecting] = useState(false);

  useEffect(() => {
    if (open) {
      // eslint-disable-next-line react-hooks/set-state-in-effect -- intentional reset when dialog opens
      setUrl(defaultUrl);
      setToken(prev => prev || defaultToken);
    }
  }, [defaultUrl, defaultToken, open]);

  const isOfficialUrl = areGatewayUrlsEquivalent(url, officialUrl);
  const needsToken = !serverSideAuth || !officialUrl || !isOfficialUrl;
  const canConnect = !connecting && Boolean(url.trim()) && (!needsToken || Boolean(token.trim()));

  const handleConnect = async () => {
    if (!url.trim() || (!token.trim() && (!serverSideAuth || !isOfficialUrl))) return;

    // Force empty token only for the official server-managed URL.
    // This allows the proxy to perform injection and prevents stale/hidden local tokens
    // from overriding server-side credentials.
    const effectiveUrl = (isOfficialUrl && officialUrl) ? officialUrl.trim() : url.trim();
    const effectiveToken = (serverSideAuth && isOfficialUrl) ? '' : token.trim();

    setConnecting(true);
    try {
      await onConnect(effectiveUrl, effectiveToken);
    } catch (err) {
      console.debug('[ConnectDialog] Connection failed:', err);
    }
    setConnecting(false);
  };

  const handleSubmit = (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    void handleConnect();
  };

  return (
    <Dialog open={open}>
      <DialogContent
        className="top-[max(0.5rem,env(safe-area-inset-top,0px))] right-[max(0.5rem,env(safe-area-inset-right,0px))] bottom-[max(0.5rem,env(safe-area-inset-bottom,0px))] left-[max(0.5rem,env(safe-area-inset-left,0px))] flex w-auto max-w-none translate-x-0 translate-y-0 flex-col gap-0 overflow-hidden rounded-[3px] p-0 [&>button]:hidden sm:top-[calc(50%_+_(env(safe-area-inset-top,0px)_-_env(safe-area-inset-bottom,0px))_/_2)] sm:right-auto sm:bottom-auto sm:left-[calc(50%_+_(env(safe-area-inset-left,0px)_-_env(safe-area-inset-right,0px))_/_2)] sm:w-full sm:max-w-[min(calc(92vw-env(safe-area-inset-left,0px)-env(safe-area-inset-right,0px)),560px)] sm:-translate-x-1/2 sm:-translate-y-1/2"
        showCloseButton={false}
      >
        <div className="shrink-0 border-b border-border px-4 py-4 sm:px-5">
          <DialogHeader className="gap-2 text-left">
            {/* The sign with its pane lit cantaloupe: Nerve is waiting on you */}
            <span className="nerve-wordmark">
              <NerveLogo size={24} static />
              <span>nerve</span>
              <Pane state="operator" className="nerve-brand-pane" label="Waiting on you" />
            </span>
            <DialogTitle className="text-[1.067rem] font-semibold leading-snug text-foreground">
              Connect to your OpenClaw gateway
            </DialogTitle>
            <DialogDescription className="max-w-[52ch] text-[0.867rem] leading-6 text-muted-foreground">
              Point Nerve at the gateway endpoint, provide your token when needed, and bring the cockpit online.
            </DialogDescription>
          </DialogHeader>
        </div>

        <form
          onSubmit={handleSubmit}
          className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto px-4 py-4 pb-[max(1.067rem,env(safe-area-inset-bottom))] sm:gap-5 sm:px-5 sm:py-5"
        >
          <div className="hidden divide-y divide-border border-b border-border pb-4 sm:block">
            <section className="pb-3">
              <h3 className="text-[0.867rem] font-semibold text-foreground">Secure local bridge</h3>
              <p className="mt-1 text-[0.8rem] leading-5 text-muted-foreground">
                Nerve talks to your gateway over WebSocket and keeps the session state in sync live.
              </p>
            </section>
            <section className="pt-3">
              <h3 className="text-[0.867rem] font-semibold text-foreground">Use server auth when available</h3>
              <p className="mt-1 text-[0.8rem] leading-5 text-muted-foreground">
                The token field disappears for the official gateway URL when the server can inject credentials safely.
              </p>
            </section>
          </div>

          <div className="grid gap-4">
            <label className="flex flex-col gap-1.5">
              <span className="text-[0.867rem] font-medium text-foreground">
                WebSocket endpoint
              </span>
              <Input
                value={url}
                onChange={e => { setUrl(e.target.value); onEdit?.(); }}
                spellCheck={false}
                placeholder="ws://127.0.0.1:18789"
                className="cockpit-input cockpit-input-mono min-h-[44px] sm:min-h-0 sm:h-[2.133rem]"
              />
            </label>
            {needsToken && (
              <label className="flex flex-col gap-1.5">
                <span className="text-[0.867rem] font-medium text-foreground">
                  Gateway token
                </span>
                <Input
                  type="password"
                  value={token}
                  onChange={e => { setToken(e.target.value); onEdit?.(); }}
                  spellCheck={false}
                  placeholder="Paste the token from your gateway config"
                  className="cockpit-input cockpit-input-mono min-h-[44px] sm:min-h-0 sm:h-[2.133rem]"
                />
              </label>
            )}
          </div>

          <div className="mt-auto flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
            <p className="max-w-[34ch] text-[0.8rem] leading-5 text-muted-foreground">
              Keep Nerve bound to localhost unless you explicitly want remote access.
            </p>
            <Button
              type="submit"
              disabled={!canConnect}
              size="lg"
              className="w-full text-[0.867rem] font-semibold sm:h-9 sm:w-auto sm:min-w-[180px]"
            >
              {connecting ? 'Connecting' : 'Connect to gateway'}
            </Button>
          </div>

          {error && (
            <div className="cockpit-note" data-tone="danger">
              {error}
            </div>
          )}
        </form>
      </DialogContent>
    </Dialog>
  );
}
