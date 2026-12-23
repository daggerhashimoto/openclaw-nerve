/**
 * Client-owned OpenAI Realtime WebRTC transport for browser voice calls.
 *
 * Mirrors the OpenClaw Control UI path: microphone track + `oai-events` data
 * channel, SDP offer exchanged through the Gateway (via Nerve's server), and
 * the `openclaw_agent_consult` / `openclaw_agent_control` function-call loop.
 * The Gateway configures instructions, tools and input transcription when it
 * creates the ephemeral provider session, so this client never sees a provider
 * API key.
 */

import { voiceCallApi } from './api';
import { parseRealtimeMessage, type ParsedToolCall } from './protocol';
import type { VoiceTranscriptLine } from './types';

const OFFER_TIMEOUT_MS = 35_000;
const CHANNEL_OPEN_TIMEOUT_MS = 25_000;
const ICE_GATHER_TIMEOUT_MS = 3_000;
const DISCONNECT_GRACE_MS = 10_000;
const MAX_TOOL_CALLS = 100;

export interface RealtimeCallCallbacks {
  onTranscript: (line: VoiceTranscriptLine) => void;
  onAgentWorking: (working: boolean) => void;
  onStatus: (status: 'listening' | 'thinking' | 'speaking') => void;
  /** Non-fatal provider notice (a failed transcription, a rejected control…). */
  onNotice: (message: string) => void;
  /** The browser blocked remote audio; the user can tap to resume it. */
  onPlaybackBlocked: () => void;
  /** The call can no longer continue and must be torn down. */
  onFatal: (message: string) => void;
  /** The provider closed the session from its side. */
  onProviderClosed: () => void;
}

export interface RealtimeCallOptions {
  sessionKey: string;
  voiceSessionId: string;
  callToken: string;
  stream: MediaStream;
  callbacks: RealtimeCallCallbacks;
}

type ResponseState = 'idle' | 'requested' | 'active';

function waitForIceGathering(peer: RTCPeerConnection, timeoutMs: number): Promise<void> {
  if (peer.iceGatheringState === 'complete') return Promise.resolve();
  return new Promise((resolve) => {
    const finish = () => {
      clearTimeout(timer);
      peer.removeEventListener('icegatheringstatechange', check);
      resolve();
    };
    const check = () => {
      if (peer.iceGatheringState === 'complete') finish();
    };
    const timer = setTimeout(finish, timeoutMs);
    peer.addEventListener('icegatheringstatechange', check);
  });
}

function parseToolArgs(args: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(args || '{}');
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : {};
  } catch {
    return {};
  }
}

/** Build the tool output the realtime model speaks after a consult finishes. */
export function buildConsultOutput(result: {
  status?: string;
  error?: string;
  terminalReply?: { disposition?: string; text?: string };
}): { result?: string; error?: string } {
  if (result.status === 'error') {
    return { error: result.error || 'The OpenClaw agent run failed.' };
  }
  if (result.terminalReply?.disposition === 'visible' && result.terminalReply.text?.trim()) {
    return { result: result.terminalReply.text.trim() };
  }
  if (result.status === 'timeout') {
    return { error: 'The OpenClaw agent is still working. Ask again in a moment for the result.' };
  }
  if (result.terminalReply?.disposition === 'silent' || result.terminalReply?.disposition === 'empty') {
    return { result: 'Done.' };
  }
  return { error: result.error || 'The OpenClaw agent finished without a spoken answer.' };
}

/**
 * Data-channel events that hand the realtime model a text note and ask it to
 * respond. Same pair OpenClaw's Control UI sends for spoken control messages
 * (`conversation.item.create` with a `user` `input_text` item, then
 * `response.create`); the Gateway owns the session instructions, so the note
 * adds context without replacing them.
 */
export function buildContextMessageEvents(text: string): [Record<string, unknown>, Record<string, unknown>] {
  return [
    {
      type: 'conversation.item.create',
      item: {
        type: 'message',
        role: 'user',
        content: [{ type: 'input_text', text }],
      },
    },
    { type: 'response.create' },
  ];
}

export class RealtimeCallTransport {
  private readonly options: RealtimeCallOptions;
  private peer: RTCPeerConnection | null = null;
  private channel: RTCDataChannel | null = null;
  private audio: HTMLAudioElement | null = null;
  private closed = false;
  private starting = false;
  private startupError: Error | null = null;
  private abortController: AbortController | null = null;
  private disconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private responseState: ResponseState = 'idle';
  private pendingResponseCreate = false;
  private readonly completedToolCalls = new Set<string>();
  /** Consult calls still waiting on the agent; drives the working indicator. */
  private readonly pendingConsults = new Set<string>();
  /** Cumulative partial text per transcript item (deltas arrive as fragments). */
  private readonly partialTranscripts = new Map<string, string>();
  private lastUserItemId: string | undefined;
  private activeAssistantItemId: string | undefined;
  private fallbackSequence = 0;

  constructor(options: RealtimeCallOptions) {
    this.options = options;
  }

  async connect(): Promise<void> {
    if (typeof RTCPeerConnection === 'undefined') {
      throw new Error('WebRTC is not available in this browser');
    }
    this.closed = false;
    this.starting = true;
    this.startupError = null;
    this.abortController = new AbortController();

    try {
      const peer = new RTCPeerConnection();
      this.peer = peer;

      for (const track of this.options.stream.getAudioTracks()) {
        peer.addTrack(track, this.options.stream);
      }

      peer.ontrack = (event) => {
        const stream = event.streams[0];
        if (stream) this.attachRemoteAudio(stream);
      };
      peer.onconnectionstatechange = () => {
        this.handleConnectionState(peer.connectionState);
      };
      peer.oniceconnectionstatechange = () => {
        this.handleConnectionState(peer.iceConnectionState);
      };

      const channel = peer.createDataChannel('oai-events');
      this.channel = channel;
      channel.onopen = () => {
        if (this.closed) return;
        this.options.callbacks.onStatus('listening');
      };
      channel.onmessage = (event) => {
        this.handleRawMessage(String(event.data));
      };
      channel.onclose = () => {
        if (this.closed) return;
        this.options.callbacks.onProviderClosed();
      };

      const offer = await peer.createOffer();
      if (this.closed) throw this.startupError ?? new Error('The call was cancelled');
      await peer.setLocalDescription(offer);
      await waitForIceGathering(peer, ICE_GATHER_TIMEOUT_MS);
      if (this.closed) throw this.startupError ?? new Error('The call was cancelled');

      const sdp = peer.localDescription?.sdp ?? offer.sdp;
      if (!sdp) throw new Error('The browser produced an empty WebRTC offer');

      const answer = await voiceCallApi.offer(this.options.callToken, sdp, {
        timeoutMs: OFFER_TIMEOUT_MS,
        signal: this.getAbortSignal(),
      });
      if (this.closed) throw this.startupError ?? new Error('The call was cancelled');
      const answerSdp = typeof answer?.sdp === 'string' ? answer.sdp : '';
      if (!answerSdp) throw new Error('The voice provider returned an empty SDP answer');
      await peer.setRemoteDescription({ type: 'answer', sdp: answerSdp });

      await this.waitForChannelOpen(channel);
      if (this.closed) throw this.startupError ?? new Error('The call was cancelled');
      this.starting = false;
    } catch (error) {
      this.starting = false;
      this.startupError = this.startupError ?? (error instanceof Error ? error : new Error(String(error)));
      this.stop();
      throw this.startupError;
    }
  }

  private waitForChannelOpen(channel: RTCDataChannel): Promise<void> {
    if (channel.readyState === 'open') return Promise.resolve();
    if (channel.readyState === 'closed') return Promise.reject(new Error('The realtime channel closed before it opened'));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        cleanup();
        reject(new Error('Timed out waiting for the realtime channel'));
      }, CHANNEL_OPEN_TIMEOUT_MS);
      const onOpen = () => {
        cleanup();
        resolve();
      };
      const onClose = () => {
        cleanup();
        reject(new Error('The realtime channel closed before it opened'));
      };
      const cleanup = () => {
        clearTimeout(timer);
        channel.removeEventListener('open', onOpen);
        channel.removeEventListener('close', onClose);
      };
      channel.addEventListener('open', onOpen);
      channel.addEventListener('close', onClose);
    });
  }

  private attachRemoteAudio(stream: MediaStream): void {
    let audio = this.audio;
    if (!audio) {
      audio = document.createElement('audio');
      audio.autoplay = true;
      audio.setAttribute('playsinline', '');
      // Keep it rendered but invisible: some mobile browsers pause or refuse
      // playback on a display:none media element.
      audio.style.position = 'fixed';
      audio.style.width = '1px';
      audio.style.height = '1px';
      audio.style.opacity = '0';
      audio.style.pointerEvents = 'none';
      document.body.append(audio);
      this.audio = audio;
    }
    audio.srcObject = stream;
    void this.tryPlay();
  }

  async tryPlay(): Promise<boolean> {
    if (!this.audio) return true;
    try {
      await this.audio.play();
      return true;
    } catch {
      if (!this.closed) this.options.callbacks.onPlaybackBlocked();
      return false;
    }
  }

  private getAbortSignal(): AbortSignal {
    if (!this.abortController) {
      this.abortController = new AbortController();
    }
    return this.abortController.signal;
  }

  private clearDisconnectTimer(): void {
    if (this.disconnectTimer !== null) {
      clearTimeout(this.disconnectTimer);
      this.disconnectTimer = null;
    }
  }

  private handleConnectionState(state: string | undefined): void {
    if (this.closed || !state) return;
    if (state === 'connected' || state === 'completed') {
      this.clearDisconnectTimer();
      return;
    }
    if (state === 'disconnected') {
      if (this.disconnectTimer === null) {
        this.options.callbacks.onNotice('The connection was interrupted. Reconnecting.');
        this.disconnectTimer = setTimeout(() => {
          this.disconnectTimer = null;
          if (this.closed) return;
          const peer = this.peer;
          const stillDisconnected = !peer
            || peer.connectionState === 'disconnected'
            || peer.iceConnectionState === 'disconnected';
          if (stillDisconnected) {
            this.fail(new Error('The realtime connection dropped'));
          }
        }, DISCONNECT_GRACE_MS);
      }
      return;
    }
    if (state === 'failed') {
      this.clearDisconnectTimer();
      this.fail(new Error('The realtime connection failed'));
    } else if (state === 'closed') {
      this.clearDisconnectTimer();
      this.fail(new Error('The realtime connection closed'));
    }
  }

  /** Browser calls can drop the first response over a provider error; report it. */
  private fail(error: Error): void {
    if (this.closed) return;
    const wasStarting = this.starting;
    if (wasStarting) {
      this.startupError = error;
    } else {
      this.options.callbacks.onFatal(error.message);
    }
    this.stop();
  }

  private send(payload: Record<string, unknown>): void {
    if (this.closed) return;
    const channel = this.channel;
    if (channel?.readyState !== 'open') return;
    channel.send(JSON.stringify(payload));
  }

  private requestResponseCreate(): void {
    if (this.responseState !== 'idle') {
      this.pendingResponseCreate = true;
      return;
    }
    this.pendingResponseCreate = false;
    this.responseState = 'requested';
    this.send({ type: 'response.create' });
  }

  private handleRawMessage(data: string): void {
    if (this.closed) return;
    const events = parseRealtimeMessage(data);
    for (const event of events) {
      switch (event.kind) {
        case 'transcript': {
          const id = this.resolveTranscriptId(event.role, event.id, event.final);
          // Deltas are fragments: show the running text, not the last piece.
          // A final transcript replaces whatever was accumulated.
          let text = event.text;
          if (event.final) {
            this.partialTranscripts.delete(id);
          } else {
            text = (this.partialTranscripts.get(id) ?? '') + event.text;
            this.partialTranscripts.set(id, text);
          }
          this.options.callbacks.onTranscript({ id, role: event.role, text, final: event.final });
          break;
        }
        case 'tool-calls':
          for (const call of event.calls) void this.handleToolCall(call);
          break;
        case 'response-started':
          this.responseState = 'active';
          this.options.callbacks.onStatus('thinking');
          break;
        case 'response-done':
          this.responseState = 'idle';
          if (event.message) this.options.callbacks.onNotice(event.message);
          if (event.status === 'completed' || event.status === 'cancelled' || event.message) {
            this.options.callbacks.onStatus('listening');
          }
          if (this.pendingResponseCreate && !this.closed) {
            this.pendingResponseCreate = false;
            this.requestResponseCreate();
          }
          break;
        case 'speech-started':
          this.options.callbacks.onStatus('listening');
          break;
        case 'speech-stopped':
          this.options.callbacks.onStatus('thinking');
          break;
        case 'error': {
          const rejectsResponseRequest = event.source !== 'transcription';
          if (rejectsResponseRequest && this.responseState === 'requested') {
            this.responseState = 'idle';
          }
          this.options.callbacks.onNotice(event.message);
          if (rejectsResponseRequest && this.responseState === 'idle' && this.pendingResponseCreate && !this.closed) {
            this.pendingResponseCreate = false;
            this.requestResponseCreate();
          }
          break;
        }
        case 'ignored':
        default:
          break;
      }
    }
  }

  /** Keep a stable entry id for partial and final events of the same item. */
  private resolveTranscriptId(
    role: 'user' | 'assistant',
    id: string | undefined,
    final: boolean,
  ): string {
    if (id) {
      if (role === 'user') this.lastUserItemId = id;
      else this.activeAssistantItemId = id;
      if (final && role === 'assistant') this.activeAssistantItemId = undefined;
      if (final && role === 'user') this.lastUserItemId = undefined;
      return id;
    }
    if (role === 'user') {
      if (final && this.lastUserItemId) {
        const reused = this.lastUserItemId;
        this.lastUserItemId = undefined;
        return reused;
      }
      const generated = `user-${++this.fallbackSequence}`;
      if (!final) this.lastUserItemId = generated;
      return generated;
    }
    if (this.activeAssistantItemId) {
      const reused = this.activeAssistantItemId;
      if (final) this.activeAssistantItemId = undefined;
      return reused;
    }
    const generated = `assistant-${++this.fallbackSequence}`;
    if (!final) this.activeAssistantItemId = generated;
    return generated;
  }

  private async handleToolCall(call: ParsedToolCall): Promise<void> {
    if (this.closed || this.completedToolCalls.has(call.callId)) return;
    if (this.completedToolCalls.size >= MAX_TOOL_CALLS) {
      this.submitToolResult(call.callId, { error: 'Too many tool calls in this voice session.' });
      return;
    }
    this.completedToolCalls.add(call.callId);

    try {
      if (call.name === 'openclaw_agent_consult') {
        this.pendingConsults.add(call.callId);
        this.options.callbacks.onAgentWorking(true);
        this.options.callbacks.onStatus('thinking');
        const args = parseToolArgs(call.args);
        const signal = this.getAbortSignal();
        const started = await voiceCallApi.toolCall(
          {
            sessionKey: this.options.sessionKey,
            voiceSessionId: this.options.voiceSessionId,
            callId: call.callId,
            name: call.name,
            args,
          },
          { signal },
        );
        if (this.closed) return;
        if (!started?.runId) throw new Error('The agent consult did not return a run id');

        const waited = await voiceCallApi.waitAgent(started.runId, 120_000, { signal });
        if (this.closed) return;
        this.submitToolResult(call.callId, buildConsultOutput(waited));
        return;
      }

      if (call.name === 'openclaw_agent_control') {
        const args = parseToolArgs(call.args);
        const text = typeof args.text === 'string' ? args.text.trim() : '';
        if (!text) throw new Error('The control tool did not include spoken text');
        const mode = typeof args.mode === 'string' && ['status', 'steer', 'cancel', 'followup'].includes(args.mode)
          ? args.mode as 'status' | 'steer' | 'cancel' | 'followup'
          : undefined;
        const result = await voiceCallApi.steer(
          {
            sessionKey: this.options.sessionKey,
            text,
            ...(mode ? { mode } : {}),
          },
          { signal: this.getAbortSignal() },
        );
        if (this.closed) return;
        // The model speaks the result; lead with the Gateway's spoken message
        // instead of making it interpret the control envelope.
        this.submitToolResult(
          call.callId,
          typeof result?.message === 'string' && result.message.trim()
            ? { result: result.message.trim(), mode: result.mode, ok: result.ok }
            : result,
        );
        return;
      }

      this.submitToolResult(call.callId, {
        error: `The tool "${call.name}" is not available in voice calls.`,
      });
    } catch (error) {
      if (!this.closed) {
        const message = error instanceof Error ? error.message : String(error);
        this.submitToolResult(call.callId, { error: message });
        this.options.callbacks.onNotice(`OpenClaw agent call failed: ${message}`);
      }
    } finally {
      this.pendingConsults.delete(call.callId);
      // Only the last consult to finish clears the indicator; control and
      // unknown-tool calls never set it, so they must not clear it either.
      if (!this.closed && this.pendingConsults.size === 0) {
        this.options.callbacks.onAgentWorking(false);
        this.options.callbacks.onStatus('listening');
      }
    }
  }

  /**
   * Give the model context it should act on now, such as why the agent placed
   * this call, and let it speak first. Needs an open data channel.
   */
  sendContextMessage(text: string): boolean {
    const trimmed = text.trim();
    if (!trimmed || this.closed || this.channel?.readyState !== 'open') return false;
    const [item] = buildContextMessageEvents(trimmed);
    if (this.responseState === 'active') this.send({ type: 'response.cancel' });
    this.send(item);
    this.requestResponseCreate();
    return true;
  }

  private submitToolResult(callId: string, output: unknown): void {
    if (this.closed) return;
    this.send({
      type: 'conversation.item.create',
      item: {
        type: 'function_call_output',
        call_id: callId,
        output: JSON.stringify(output),
      },
    });
    this.options.callbacks.onStatus('thinking');
    this.requestResponseCreate();
  }

  stop(): void {
    if (this.closed && !this.peer && !this.abortController) return;
    this.closed = true;
    this.starting = false;
    this.responseState = 'idle';
    this.pendingResponseCreate = false;
    this.clearDisconnectTimer();

    if (this.abortController) {
      this.abortController.abort();
      this.abortController = null;
    }

    const channel = this.channel;
    this.channel = null;
    if (channel) {
      channel.onopen = null;
      channel.onmessage = null;
      channel.onclose = null;
      try {
        channel.close();
      } catch {
        // Already closing.
      }
    }

    const peer = this.peer;
    this.peer = null;
    if (peer) {
      peer.ontrack = null;
      peer.onconnectionstatechange = null;
      peer.oniceconnectionstatechange = null;
      try {
        peer.close();
      } catch {
        // Already closed.
      }
    }

    const audio = this.audio;
    this.audio = null;
    if (audio) {
      audio.pause();
      audio.srcObject = null;
      audio.remove();
    }

    this.completedToolCalls.clear();
    this.pendingConsults.clear();
    this.partialTranscripts.clear();
  }

  get startupFailure(): Error | null {
    return this.startupError;
  }
}
