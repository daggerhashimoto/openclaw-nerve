/** Draws a part of the Desk in a test, with everything it needs around it. */
import type { ReactNode } from 'react';
import { DeskEnvProvider, type DeskEnv } from './deskEnv';
import { testEnv } from './testEnv';

export function InDesk({ env = testEnv(), children }: { env?: DeskEnv; children: ReactNode }) {
  return <DeskEnvProvider value={env}>{children}</DeskEnvProvider>;
}
