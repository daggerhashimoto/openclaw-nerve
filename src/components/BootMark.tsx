import { Pane } from '@/components/ui/Pane';
import NerveLogo from '@/components/NerveLogo';

/**
 * The first screen while Nerve loads: the sign with its pane off, the building before the lights
 * come on, the mark firing. The sign-in check and the first connect to the gateway both show it,
 * so the hand-off between them is not seen.
 */
export function BootMark() {
  return (
    <div className="flex h-dvh w-screen items-center justify-center bg-background" aria-busy="true" aria-label="Loading">
      <span className="nerve-wordmark">
        <NerveLogo size={24} />
        <span>nerve</span>
        <Pane state="off" className="nerve-brand-pane" />
      </span>
    </div>
  );
}
