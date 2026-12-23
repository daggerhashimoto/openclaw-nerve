import type { PendingInput } from '../intervention';

/** What will happen to a message that waits, or what became of it. */
export function waitingWords(row: PendingInput): string {
  if (row.note || row.reason) return row.note || row.reason || '';
  switch (row.state) {
    case 'queued': return 'Goes in when this reply ends';
    case 'cancelled': return 'Cancelled';
    case 'revoked': return 'Cancelled, access changed';
    case 'unknown': return 'Waiting for a delivery receipt. Do not resend.';
    default:
      if (row.now === 'available') return 'Send now interrupts the wait, not background commands.';
      if (row.now !== 'blocked') return 'Waiting for this reply to take it';
      return row.tools.length ? `Waiting for ${row.tools.join(', ')} to finish safely.` : 'This runtime cannot interrupt the wait.';
  }
}
