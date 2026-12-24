import { useId, useState, useEffect } from 'react';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Lamp } from '@/components/ui/Lamp';
import { Wordmark } from '@/components/Wordmark';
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
  const ids = useId();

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
      <DialogContent className="flex flex-col gap-0 overflow-hidden p-0 sm:max-w-[37.3333rem]" showCloseButton={false}>
        <DialogHeader className="shrink-0 gap-0 border-b border-border px-[1.6rem] pb-[1.3333rem] pt-[1.4667rem] text-left">
          <Wordmark still />
          <DialogTitle className="type-heading mt-[1.3333rem] text-balance">Connect to your OpenClaw gateway</DialogTitle>
          <DialogDescription>Nerve talks to it over a WebSocket and keeps your chats up to date.</DialogDescription>
        </DialogHeader>

        <form onSubmit={handleSubmit} className="flex min-h-0 flex-1 flex-col">
          <div className="grid min-h-0 flex-1 gap-[1.3333rem] overflow-y-auto px-[1.6rem] py-[1.3333rem] [scrollbar-gutter:auto]!">
            <div>
              <label htmlFor={`${ids}-url`} className="type-text block text-heading">Address</label>
              <p id={`${ids}-url-hint`} className="type-small">Keep Nerve on localhost unless you want to reach it from elsewhere.</p>
              <Input
                id={`${ids}-url`}
                mono
                size={36}
                value={url}
                onChange={e => { setUrl(e.target.value); onEdit?.(); }}
                spellCheck={false}
                aria-describedby={`${ids}-url-hint`}
                placeholder="ws://127.0.0.1:18789"
                className="mt-[0.5333rem]"
              />
            </div>
            {needsToken ? (
              <div>
                <label htmlFor={`${ids}-token`} className="type-text block text-heading">Token</label>
                <p id={`${ids}-token-hint`} className="type-small">It is in the config of the gateway. When this server can sign in for you, you are not asked for it.</p>
                <Input
                  id={`${ids}-token`}
                  mono
                  size={36}
                  type="password"
                  value={token}
                  onChange={e => { setToken(e.target.value); onEdit?.(); }}
                  spellCheck={false}
                  aria-describedby={`${ids}-token-hint`}
                  placeholder="Paste the token"
                  className="mt-[0.5333rem]"
                />
              </div>
            ) : (
              <p className="type-small">This server signs in for you, so no token is needed.</p>
            )}
            {error && (
              <p role="alert" className="type-text flex items-baseline gap-[0.6667rem] text-red-text">
                <Lamp state="error" />
                <span className="min-w-0 break-words">{error}</span>
              </p>
            )}
          </div>
          <div className="flex shrink-0 border-t border-border px-[1.6rem] pb-[1.2rem] pt-[1.0667rem]">
            <Button variant="main" type="submit" keycap="↵" busy={connecting} disabled={!connecting && !canConnect}>Connect</Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}
