/**
 * The wire contract of the Better button.
 *
 * `better-prompt.session.v1` is registered by the optional `better-prompt` OpenClaw
 * plugin (the Control UI half of pi-better v0.2.x by Nico Bailon, MIT:
 * https://github.com/nicobailon/pi-better). The types are copied rather than imported
 * because the plugin may not be installed at all; the Gateway method is the contract.
 *
 * `send` is part of the plugin's contract for its own "Better and send" action. Nerve
 * never starts a run with it: this button only rewrites the composer draft, which the
 * user reads and sends by hand.
 */

export const BETTER_METHOD = 'better-prompt.session.v1';

/** Held by the browser that started the run; only it reads, cancels or takes the run. */
export interface BetterReceipt {
  runId: string;
  token: string;
}

export interface BetterToolRow {
  label: string;
  state: 'running' | 'ok' | 'failed';
}

export interface BetterProgress {
  tools: BetterToolRow[];
  toolCount: number;
  failedCount: number;
  done: boolean;
}

/** This browser's run in this chat, running or finished and not yet taken. */
export interface BetterActive {
  runId?: string;
  startedAt?: number;
  send?: boolean;
  progress?: BetterProgress;
}

export interface BetterResult {
  improved?: string;
  /** The chat did not let the helper run commands, so it worked with `read` and `ls` only. */
  readOnly?: boolean;
  error?: string;
  cancelled?: boolean;
}

export interface BetterStarted {
  runId: string;
  startedAt: number;
  token: string;
}
