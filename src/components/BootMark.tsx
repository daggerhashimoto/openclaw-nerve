import { Wordmark } from './Wordmark';

/**
 * The first screen while Nerve loads: the sign alone on its ground, the mark firing. The sign-in
 * check and the first connect to the gateway both show it, so the hand-off between them is not seen.
 */
export function BootMark() {
  return (
    <div className="paper-ground flex h-dvh w-screen items-center justify-center" aria-busy="true" aria-label="Loading">
      <Wordmark />
    </div>
  );
}
