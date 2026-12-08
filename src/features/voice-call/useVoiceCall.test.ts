/** Lifecycle tests for useVoiceCall: stale create results, close retry, no expiresAt timer. */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act, waitFor } from '@testing-library/react';
import { voiceCallApi } from './api';
import { useVoiceCall } from './useVoiceCall';

vi.mock('./api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./api')>();
  return {
    ...actual,
    closeVoiceCallKeepalive: vi.fn(),
    voiceCallApi: {
      catalog: vi.fn(),
      create: vi.fn(),
      close: vi.fn(),
      transcript: vi.fn(),
      toolCall: vi.fn(),
      waitAgent: vi.fn(),
      steer: vi.fn(),
    },
  };
});

vi.mock('./readiness', () => ({
  resolveRealtimeReadiness: () => ({ ready: true }),
}));

vi.mock('./realtimeTransport', () => ({
  RealtimeCallTransport: class {
    connect = vi.fn(async () => undefined);
    stop = vi.fn();
    tryPlay = vi.fn(async () => true);
  },
}));

const TARGET = { sessionKey: 'agent:linus:main', agentId: 'linus', agentName: 'Linus' };

function created(id: string, extra: Record<string, unknown> = {}) {
  return { voiceSessionId: id, callToken: `token-${id}`, ...extra } as never;
}

const api = vi.mocked(voiceCallApi);
const closedIds = () => api.close.mock.calls.map(([body]) => body.voiceSessionId);

describe('useVoiceCall', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    Object.defineProperty(window, 'isSecureContext', { value: true, configurable: true });
    const track = { stop: vi.fn(), enabled: true };
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: {
        getUserMedia: vi.fn(async () => ({
          getTracks: () => [track],
          getAudioTracks: () => [track],
        })),
      },
    });
    api.catalog.mockResolvedValue({} as never);
    api.close.mockResolvedValue(undefined as never);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  });

  afterEach(() => {
    delete (window as unknown as { NerveAndroid?: unknown }).NerveAndroid;
    vi.restoreAllMocks();
  });

  /** Install the native app bridge and return the `call-muted` values it receives. */
  function installBridge() {
    const postMessage = vi.fn();
    (window as unknown as { NerveAndroid?: unknown }).NerveAndroid = { postMessage };
    return () => postMessage.mock.calls
      .map(([message]) => JSON.parse(message as string) as { type: string; muted?: boolean })
      .filter((message) => message.type === 'call-muted')
      .map((message) => message.muted);
  }

  it('does not end a healthy call when expiresAt (the client-secret window) passes', async () => {
    api.create.mockResolvedValue(created('voice-a', { expiresAt: Date.now() + 40 }));
    const { result, unmount } = renderHook(() => useVoiceCall(TARGET));
    await waitFor(() => expect(result.current.state.phase).toBe('connected'));

    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(result.current.state.phase).toBe('connected');
    expect(api.close).not.toHaveBeenCalled();
    unmount();
  });

  it('keeps a session eligible for close when the first close fails', async () => {
    api.create.mockResolvedValueOnce(created('voice-a')).mockResolvedValueOnce(created('voice-b'));
    api.close.mockRejectedValueOnce(new Error('network down'));
    const { result, unmount } = renderHook(() => useVoiceCall(TARGET));
    await waitFor(() => expect(result.current.state.phase).toBe('connected'));

    await act(async () => { await result.current.end(); });
    expect(closedIds()).toEqual(['voice-a']);

    // Retry startup closes the session that survived the failed close.
    await act(async () => { await result.current.start(); });
    expect(closedIds()).toEqual(['voice-a', 'voice-a']);
    await waitFor(() => expect(result.current.state.phase).toBe('connected'));
    unmount();
  });

  it('shares one in-flight close instead of sending duplicates', async () => {
    api.create.mockResolvedValue(created('voice-a'));
    let release: () => void = () => undefined;
    api.close.mockImplementation(() => new Promise((resolve) => { release = () => resolve(undefined as never); }));
    const { result, unmount } = renderHook(() => useVoiceCall(TARGET));
    await waitFor(() => expect(result.current.state.phase).toBe('connected'));

    let ending: Promise<void> = Promise.resolve();
    act(() => { ending = result.current.end(); });
    await waitFor(() => expect(api.close).toHaveBeenCalledTimes(1));
    release();
    await act(async () => { await ending; });
    expect(api.close).toHaveBeenCalledTimes(1);
    unmount();
  });

  it('does not request the microphone when the call is ended during retry cleanup', async () => {
    api.create.mockResolvedValue(created('voice-a'));
    api.close.mockRejectedValueOnce(new Error('network down'));
    const { result, unmount } = renderHook(() => useVoiceCall(TARGET));
    await waitFor(() => expect(result.current.state.phase).toBe('connected'));
    const getUserMedia = vi.mocked(navigator.mediaDevices.getUserMedia);
    expect(getUserMedia).toHaveBeenCalledTimes(1);

    // The first close fails, so the session survives and the retry must close it.
    await act(async () => { await result.current.end(); });

    let release: () => void = () => undefined;
    api.close.mockImplementation(() => new Promise((resolve) => { release = () => resolve(undefined as never); }));
    let retrying: Promise<void> = Promise.resolve();
    act(() => { retrying = result.current.start(); });
    await waitFor(() => expect(api.close).toHaveBeenCalledTimes(2));

    // End the call while the retry still waits for the earlier session to close.
    let ending: Promise<void> = Promise.resolve();
    act(() => { ending = result.current.end(); });
    release();
    await act(async () => { await Promise.all([retrying, ending]); });

    expect(getUserMedia).toHaveBeenCalledTimes(1);
    expect(api.create).toHaveBeenCalledTimes(1);
    expect(result.current.state.phase).toBe('ended');
    unmount();
  });

  it('ends the call at once on Hang up from the Android in-call notification', async () => {
    api.create.mockResolvedValue(created('voice-a'));
    const { result, unmount } = renderHook(() => useVoiceCall(TARGET));
    await waitFor(() => expect(result.current.state.phase).toBe('connected'));
    const track = (await vi.mocked(navigator.mediaDevices.getUserMedia).mock.results[0].value).getTracks()[0];

    await act(async () => { window.dispatchEvent(new CustomEvent('nerve-android:hangup')); });

    await waitFor(() => expect(result.current.state.phase).toBe('ended'));
    expect(track.stop).toHaveBeenCalled();
    expect(closedIds()).toEqual(['voice-a']);
    unmount();
  });

  it('applies Mute from the iOS call screen and confirms it with preventDefault', async () => {
    api.create.mockResolvedValue(created('voice-a'));
    const { result, unmount } = renderHook(() => useVoiceCall(TARGET));
    await waitFor(() => expect(result.current.state.phase).toBe('connected'));
    const track = (await vi.mocked(navigator.mediaDevices.getUserMedia).mock.results[0].value).getAudioTracks()[0];

    const mute = new CustomEvent('nerve-android:set-muted', { detail: { muted: true }, cancelable: true });
    act(() => { window.dispatchEvent(mute); });
    expect(mute.defaultPrevented).toBe(true);
    expect(track.enabled).toBe(false);
    expect(result.current.state.muted).toBe(true);

    // Setting the state it already has is applied too, not toggled.
    const again = new CustomEvent('nerve-android:set-muted', { detail: { muted: true }, cancelable: true });
    act(() => { window.dispatchEvent(again); });
    expect(again.defaultPrevented).toBe(true);
    expect(track.enabled).toBe(false);

    const unmute = new CustomEvent('nerve-android:set-muted', { detail: { muted: false }, cancelable: true });
    act(() => { window.dispatchEvent(unmute); });
    expect(unmute.defaultPrevented).toBe(true);
    expect(track.enabled).toBe(true);
    expect(result.current.state.muted).toBe(false);
    unmount();
  });

  it('tells the native app when the page Mute button changes the mute', async () => {
    const mutedMessages = installBridge();
    api.create.mockResolvedValue(created('voice-a'));
    const { result, unmount } = renderHook(() => useVoiceCall(TARGET));
    await waitFor(() => expect(result.current.state.phase).toBe('connected'));
    const track = (await vi.mocked(navigator.mediaDevices.getUserMedia).mock.results[0].value).getAudioTracks()[0];

    act(() => { result.current.toggleMute(); });
    expect(track.enabled).toBe(false);
    expect(mutedMessages()).toEqual([true]);

    act(() => { result.current.toggleMute(); });
    expect(track.enabled).toBe(true);
    expect(mutedMessages()).toEqual([true, false]);
    unmount();
  });

  it('does not post a mute that came from the iOS call screen back to the native app', async () => {
    const mutedMessages = installBridge();
    api.create.mockResolvedValue(created('voice-a'));
    const { result, unmount } = renderHook(() => useVoiceCall(TARGET));
    await waitFor(() => expect(result.current.state.phase).toBe('connected'));

    const mute = new CustomEvent('nerve-android:set-muted', { detail: { muted: true }, cancelable: true });
    act(() => { window.dispatchEvent(mute); });
    const unmute = new CustomEvent('nerve-android:set-muted', { detail: { muted: false }, cancelable: true });
    act(() => { window.dispatchEvent(unmute); });

    expect(mute.defaultPrevented).toBe(true);
    expect(unmute.defaultPrevented).toBe(true);
    expect(mutedMessages()).toEqual([]);
    unmount();
  });

  it('posts no mute before the call is connected, and mutes without a native app', async () => {
    const mutedMessages = installBridge();
    api.create.mockImplementation(() => new Promise(() => undefined));
    const pending = renderHook(() => useVoiceCall(TARGET));
    await waitFor(() => expect(api.create).toHaveBeenCalledTimes(1));
    act(() => { pending.result.current.toggleMute(); });
    expect(pending.result.current.state.muted).toBe(false);
    expect(mutedMessages()).toEqual([]);
    pending.unmount();

    // A plain browser has no bridge: the page Mute button still works.
    delete (window as unknown as { NerveAndroid?: unknown }).NerveAndroid;
    api.create.mockResolvedValue(created('voice-b'));
    const { result, unmount } = renderHook(() => useVoiceCall(TARGET));
    await waitFor(() => expect(result.current.state.phase).toBe('connected'));
    act(() => { result.current.toggleMute(); });
    expect(result.current.state.muted).toBe(true);
    unmount();
  });

  it('does not confirm Mute from the iOS call screen before the call is connected', async () => {
    api.create.mockImplementation(() => new Promise(() => undefined));
    const { result, unmount } = renderHook(() => useVoiceCall(TARGET));
    await waitFor(() => expect(api.create).toHaveBeenCalledTimes(1));

    const mute = new CustomEvent('nerve-android:set-muted', { detail: { muted: true }, cancelable: true });
    act(() => { window.dispatchEvent(mute); });
    expect(mute.defaultPrevented).toBe(false);
    expect(result.current.state.muted).toBe(false);

    const malformed = new CustomEvent('nerve-android:set-muted', { detail: { muted: 'yes' }, cancelable: true });
    act(() => { window.dispatchEvent(malformed); });
    expect(malformed.defaultPrevented).toBe(false);
    unmount();
  });

  it('closes a stale create result without touching the newer call', async () => {
    let resolveA: (value: never) => void = () => undefined;
    api.create
      .mockImplementationOnce(() => new Promise((resolve) => { resolveA = resolve as (value: never) => void; }))
      .mockResolvedValueOnce(created('voice-b'));
    const { result, unmount } = renderHook(() => useVoiceCall(TARGET));
    await waitFor(() => expect(api.create).toHaveBeenCalledTimes(1));

    // End call A while its create is still in flight, then start call B.
    await act(async () => { await result.current.end(); });
    await act(async () => { await result.current.start(); });
    await waitFor(() => expect(result.current.state.phase).toBe('connected'));
    expect(closedIds()).toEqual([]);

    // A's create finally returns: only A's own session is closed.
    await act(async () => { resolveA(created('voice-a')); });
    await waitFor(() => expect(closedIds()).toEqual(['voice-a']));
    expect(result.current.state.phase).toBe('connected');

    // Ending B must still close B's session.
    await act(async () => { await result.current.end(); });
    expect(closedIds()).toEqual(['voice-a', 'voice-b']);
    unmount();
  });
});
