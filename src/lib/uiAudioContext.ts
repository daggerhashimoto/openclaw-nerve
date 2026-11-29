/**
 * Options for the AudioContexts that only play UI sounds: call tones and
 * pings.
 *
 * `latencyHint: 'playback'` keeps these sounds off Android's shared
 * low-latency output. Android runs that output as media, and a WebRTC call
 * whose audio starts while it is open joins it: the agent's voice then follows
 * media volume (silent at zero) and can only play on the loudspeaker. A
 * playback-latency context uses a normal output instead, so the call opens its
 * own voice-call stream, which follows call volume and the earpiece or speaker
 * route. Desktop browsers only buffer these short sounds a little longer.
 */
export const UI_AUDIO_CONTEXT_OPTIONS: AudioContextOptions = { latencyHint: 'playback' };
