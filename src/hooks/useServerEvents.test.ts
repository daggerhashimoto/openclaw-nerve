import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { useServerEvents, type ServerEvent } from './useServerEvents';

// Mock EventSource
class MockEventSource {
  static instances: MockEventSource[] = [];
  
  url: string;
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onmessage: ((e: MessageEvent) => void) | null = null;
  readyState = 0; // CONNECTING
  
  private eventListeners: Map<string, ((e: MessageEvent) => void)[]> = new Map();
  
  constructor(url: string) {
    this.url = url;
    MockEventSource.instances.push(this);
    
    // Simulate async connection
    setTimeout(() => {
      this.readyState = 1; // OPEN
      this.onopen?.();
    }, 10);
  }
  
  addEventListener(type: string, handler: (e: MessageEvent) => void) {
    const handlers = this.eventListeners.get(type) || [];
    handlers.push(handler);
    this.eventListeners.set(type, handlers);
  }
  
  removeEventListener(type: string, handler: (e: MessageEvent) => void) {
    const handlers = this.eventListeners.get(type) || [];
    const idx = handlers.indexOf(handler);
    if (idx >= 0) handlers.splice(idx, 1);
  }
  
  dispatchEvent(type: string, data: unknown) {
    const event = new MessageEvent(type, { data: JSON.stringify(data) });
    const handlers = this.eventListeners.get(type) || [];
    for (const h of handlers) h(event);
    this.onmessage?.(event);
  }
  
  simulateError() {
    this.readyState = 2; // CLOSED
    this.onerror?.();
  }
  
  close() {
    this.readyState = 2; // CLOSED
    const idx = MockEventSource.instances.indexOf(this);
    if (idx >= 0) MockEventSource.instances.splice(idx, 1);
  }
  
  static clear() {
    MockEventSource.instances = [];
  }
  
  static getLatest(): MockEventSource | undefined {
    return MockEventSource.instances[MockEventSource.instances.length - 1];
  }
}

describe('useServerEvents', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    MockEventSource.clear();
    // @ts-expect-error - mocking global
    global.EventSource = MockEventSource;
  });
  
  afterEach(() => {
    vi.useRealTimers();
    MockEventSource.clear();
  });
  
  it('should connect to SSE endpoint', async () => {
    const onEvent = vi.fn();
    
    renderHook(() => useServerEvents(onEvent));
    
    await act(async () => {
      await vi.advanceTimersByTimeAsync(50);
    });
    
    expect(MockEventSource.instances.length).toBe(1);
    expect(MockEventSource.instances[0].url).toBe('/api/events');
  });
  
  it('should report connected state after connection', async () => {
    const onEvent = vi.fn();
    
    const { result } = renderHook(() => useServerEvents(onEvent));
    
    expect(result.current.connected).toBe(false);
    
    await act(async () => {
      await vi.advanceTimersByTimeAsync(50);
    });
    
    expect(result.current.connected).toBe(true);
  });
  
  it('should call onEvent for memory.changed events', async () => {
    const onEvent = vi.fn();
    
    renderHook(() => useServerEvents(onEvent));
    
    await act(async () => {
      await vi.advanceTimersByTimeAsync(50);
    });
    
    const es = MockEventSource.getLatest()!;
    const event: ServerEvent = {
      event: 'memory.changed',
      data: { source: 'file' },
      ts: Date.now(),
    };
    
    act(() => {
      es.dispatchEvent('memory.changed', event);
    });
    
    expect(onEvent).toHaveBeenCalledWith(event);
  });
  
  it('should not call onEvent for ping events', async () => {
    const onEvent = vi.fn();
    
    renderHook(() => useServerEvents(onEvent));
    
    await act(async () => {
      await vi.advanceTimersByTimeAsync(50);
    });
    
    const es = MockEventSource.getLatest()!;
    const pingEvent: ServerEvent = {
      event: 'ping',
      data: {},
      ts: Date.now(),
    };
    
    act(() => {
      es.dispatchEvent('ping', pingEvent);
    });
    
    expect(onEvent).not.toHaveBeenCalled();
  });
  
  it('should not connect when disabled', async () => {
    const onEvent = vi.fn();
    
    renderHook(() => useServerEvents(onEvent, { enabled: false }));
    
    await act(async () => {
      await vi.advanceTimersByTimeAsync(50);
    });
    
    expect(MockEventSource.instances.length).toBe(0);
  });
  
  it('should reconnect on error with exponential backoff', async () => {
    const onEvent = vi.fn();
    
    const { result } = renderHook(() => 
      useServerEvents(onEvent, { reconnectBaseDelay: 100 })
    );
    
    await act(async () => {
      await vi.advanceTimersByTimeAsync(50);
    });
    
    expect(result.current.reconnectAttempts).toBe(0);
    
    // Simulate error
    const es = MockEventSource.getLatest()!;
    act(() => {
      es.simulateError();
    });
    
    expect(result.current.connected).toBe(false);
    expect(result.current.reconnectAttempts).toBe(1);
    
    // Wait for reconnect
    await act(async () => {
      await vi.advanceTimersByTimeAsync(150);
    });
    
    // Should have new connection
    expect(MockEventSource.instances.length).toBe(1);
  });
  
  describe('onReconnect', () => {
    const connectedEvent: ServerEvent = { event: 'connected', data: {}, ts: 1 };

    it('does not fire on the first connect', async () => {
      const onReconnect = vi.fn();
      renderHook(() => useServerEvents(vi.fn(), { onReconnect }));

      await act(async () => {
        await vi.advanceTimersByTimeAsync(50);
      });
      act(() => {
        MockEventSource.getLatest()!.dispatchEvent('connected', connectedEvent);
      });

      expect(onReconnect).not.toHaveBeenCalled();
    });

    it('fires once when the stream is back after a drop, and again after the next drop', async () => {
      const onReconnect = vi.fn();
      const onEvent = vi.fn();
      renderHook(() => useServerEvents(onEvent, { onReconnect, reconnectBaseDelay: 100 }));

      await act(async () => {
        await vi.advanceTimersByTimeAsync(50);
      });
      act(() => {
        MockEventSource.getLatest()!.dispatchEvent('connected', connectedEvent);
      });

      act(() => {
        MockEventSource.getLatest()!.simulateError();
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(150);
      });
      // Reconnecting is not being back: nothing until the server answers.
      expect(onReconnect).not.toHaveBeenCalled();

      act(() => {
        MockEventSource.getLatest()!.dispatchEvent('connected', connectedEvent);
      });
      expect(onReconnect).toHaveBeenCalledTimes(1);
      expect(onEvent).toHaveBeenCalledWith(connectedEvent);

      // Another `connected` without a drop in between is not a reconnect.
      act(() => {
        MockEventSource.getLatest()!.dispatchEvent('connected', connectedEvent);
      });
      expect(onReconnect).toHaveBeenCalledTimes(1);

      act(() => {
        MockEventSource.getLatest()!.simulateError();
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(150);
      });
      act(() => {
        MockEventSource.getLatest()!.dispatchEvent('connected', connectedEvent);
      });
      expect(onReconnect).toHaveBeenCalledTimes(2);
    });

    it('does not fire for other events that follow a drop', async () => {
      const onReconnect = vi.fn();
      renderHook(() => useServerEvents(vi.fn(), { onReconnect, reconnectBaseDelay: 100 }));

      await act(async () => {
        await vi.advanceTimersByTimeAsync(50);
      });
      act(() => {
        MockEventSource.getLatest()!.simulateError();
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(150);
      });
      act(() => {
        MockEventSource.getLatest()!.dispatchEvent('memory.changed', { event: 'memory.changed', data: {}, ts: 2 });
      });

      expect(onReconnect).not.toHaveBeenCalled();
    });
  });

  it('should cleanup on unmount', async () => {
    const onEvent = vi.fn();
    
    const { unmount } = renderHook(() => useServerEvents(onEvent));
    
    await act(async () => {
      await vi.advanceTimersByTimeAsync(50);
    });
    
    expect(MockEventSource.instances.length).toBe(1);
    
    unmount();
    
    expect(MockEventSource.instances.length).toBe(0);
  });
  
  it('hands each event to the callback without re-rendering the component that holds the stream', async () => {
    const onEvent = vi.fn();
    let renders = 0;

    renderHook(() => {
      renders += 1;
      return useServerEvents(onEvent);
    });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(50);
    });
    const rendersBefore = renders;

    const es = MockEventSource.getLatest()!;
    const event: ServerEvent = {
      event: 'file.changed',
      data: { path: 'notes/plan.md', agentId: 'main' },
      ts: 123456,
    };

    act(() => {
      es.dispatchEvent('file.changed', event);
      es.dispatchEvent('file.changed', { ...event, ts: 123457 });
    });

    expect(onEvent).toHaveBeenCalledWith(event);
    expect(renders).toBe(rendersBefore);
  });
});
