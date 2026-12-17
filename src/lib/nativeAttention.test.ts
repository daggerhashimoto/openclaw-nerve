import { describe, expect, it } from 'vitest';
import { readNativeAttention } from './nativeAttention';

describe('native attention connection policy', () => {
  const gateway = 'wss://gateway.test/ws';
  const hello = { auth: { method: 'token', role: 'operator', scopes: ['operator.read'] },
    controlUiUrl: 'https://gateway.test/control' };
  it('requires browser credentials and answered grants, not the relay device', () => {
    expect(readNativeAttention(hello, gateway, false)).toBeNull();
    expect(readNativeAttention({}, gateway, true)).toBeNull();
    expect(readNativeAttention({ auth: { ...hello.auth, method: 'device-token' } }, gateway, true)).toBeNull();
    expect(readNativeAttention(hello, gateway, true)).toEqual({
      progress: true, questions: false, requester: false, approvals: false, controlUi: hello.controlUiUrl,
    });
  });
  it.each(['https://elsewhere.test', 'https://gateway.test/?token=x', 'javascript:alert(1)',
    'https://token@gateway.test', 'http://gateway.test', 'https://gateway.test/#x'])('rejects %s', controlUiUrl => {
    expect(readNativeAttention({ ...hello, controlUiUrl }, gateway, true)?.controlUi).toBeUndefined();
  });
  it('offers a loopback Control UI only to a browser on that machine', () => {
    const local = { ...hello, controlUiUrl: 'http://127.0.0.1:18789/' };
    const link = (page: string) => readNativeAttention(local, 'ws://127.0.0.1:18789/ws', true, false, page)?.controlUi;
    expect(link('localhost')).toBe(local.controlUiUrl);
    expect(link('nerve.example.test')).toBeUndefined();
  });
});
