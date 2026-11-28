/** Agent → operator call requests, as served by /api/calls. */

export type CallUrgency = 'normal' | 'critical';

export type CallRequestState =
  | 'ringing'
  | 'answered'
  | 'declined'
  | 'missed'
  | 'cancelled'
  | 'expired';

export interface CallRequest {
  id: string;
  agentId: string;
  /** Agent-prefixed session the call opens in. */
  sessionKey: string;
  reason: string;
  urgency: CallUrgency;
  createdAt: number;
  ringUntil: number;
  state: CallRequestState;
  updatedAt: number;
  endedAt?: number;
  /** The operator client (its `clientId`) that answered or declined it. */
  resolvedBy?: string;
  seenAt?: number;
  dismissedAt?: number;
}

export interface CallsSnapshot {
  active: CallRequest | null;
  missed: CallRequest[];
  unseenMissed: number;
}

export type CallDeepLinkAction = 'answer' | 'decline';

export interface CallDeepLink {
  callId: string;
  action: CallDeepLinkAction;
}
