/** Shared types for the browser realtime voice call surface. */

export type VoiceCallRole = 'user' | 'assistant';

export interface VoiceTranscriptLine {
  /** Stable provider item id, also used as the Gateway transcript entry id. */
  id: string;
  role: VoiceCallRole;
  text: string;
  final: boolean;
}

export interface VoiceCatalogProvider {
  id: string;
  label?: string;
  configured?: boolean;
  aliases?: string[];
  modes?: string[];
  transports?: string[];
  models?: string[];
  voices?: string[];
  supportsBrowserSession?: boolean;
  supportsToolCalls?: boolean;
  supportsVideoFrames?: boolean;
}

export interface VoiceCatalogGroup {
  ready?: boolean;
  activeProvider?: string;
  providers: VoiceCatalogProvider[];
}

export interface VoiceCatalog {
  modes: string[];
  transports: string[];
  brains: string[];
  speech?: VoiceCatalogGroup;
  transcription?: VoiceCatalogGroup;
  realtime: VoiceCatalogGroup;
}

export interface CreateVoiceCallRequest {
  sessionKey: string;
  provider?: string;
  model?: string;
  voice?: string;
  vadThreshold?: number;
  silenceDurationMs?: number;
  prefixPaddingMs?: number;
  reasoningEffort?: string;
}

export interface CreateVoiceCallResponse {
  provider: string;
  transport: 'webrtc';
  voiceSessionId: string;
  /** Opaque, one-use token for the server-side SDP exchange. */
  callToken: string;
  model?: string;
  voice?: string;
  expiresAt?: number;
  clientControl?: { owner: 'gateway' };
}

export interface VoiceToolCallResponse {
  runId: string;
  idempotencyKey?: string;
  agentId?: string;
  agentSessionKey?: string;
}

export interface VoiceAgentWaitResponse {
  status?: string;
  error?: string;
  terminalReply?: {
    disposition?: string;
    text?: string;
  };
}

export interface VoiceSteerResponse {
  ok?: boolean;
  mode?: string;
  message?: string;
  speak?: boolean;
  suppress?: boolean;
  reason?: string;
}
