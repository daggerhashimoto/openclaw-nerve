/** Status wording for the call screen. */

import type { VoiceCallPhase } from './callMachine';

/** How long the "<Agent> picked up" moment shows once an outgoing call connects. */
export const PICKED_UP_MS = 1_600;

export interface StatusLabelOptions {
  agentWorking: boolean;
  muted: boolean;
  incoming?: boolean;
  pickedUp?: boolean;
  agentName?: string;
}

export function statusLabel(phase: VoiceCallPhase, options: StatusLabelOptions): string {
  const { agentWorking, muted, incoming = false, pickedUp = false, agentName = 'Agent' } = options;
  switch (phase) {
    case 'requesting-mic':
      return 'Waiting for microphone permission…';
    case 'creating':
      return incoming ? 'Connecting…' : 'Calling…';
    case 'connecting':
      return incoming ? 'Connecting…' : 'Ringing…';
    case 'connected':
      if (pickedUp) return `${agentName} picked up`;
      if (agentWorking) return 'Agent is working…';
      return muted ? 'Connected — microphone muted' : 'Connected';
    case 'ending':
      return 'Ending call…';
    case 'ended':
      return 'Call ended';
    case 'error':
      return 'Call failed';
    default:
      return 'Ready';
  }
}
