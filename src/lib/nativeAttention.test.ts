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
      progress: true, progressWrite: false, progressAgentScope: false,
      questions: false, requester: false, approvals: false, controlUi: hello.controlUiUrl,
    });
  });
  it('separates progress reads, update requests and support for explicit session owners', () => {
    expect(readNativeAttention(hello, gateway, false, true)).toMatchObject({ progress: true, progressWrite: false });
    expect(readNativeAttention({
      auth: { ...hello.auth, scopes: ['operator.write'] },
      features: { capabilities: ['progress-card-agent-scope-v1'] },
    }, gateway, false, true)).toMatchObject({ progress: true, progressWrite: true, progressAgentScope: true });
  });

  it('requires a trusted connection and a granted operator scope for progress requests', () => {
    const writer = { auth: { ...hello.auth, scopes: ['operator.write'] } };
    expect(readNativeAttention(writer, gateway, false, false)).toBeNull();
    expect(readNativeAttention({ auth: { ...writer.auth, role: 'node' } }, gateway, false, true)).toBeNull();
    expect(readNativeAttention(hello, gateway, false, true)?.progressWrite).toBe(false);
    expect(readNativeAttention(writer, gateway, true, false)?.progressWrite).toBe(true);
    expect(readNativeAttention(writer, gateway, false, true)).toMatchObject({
      progressWrite: true, approvals: false, requester: false,
    });
  });
  it('offers no update request to a connection whose session cap is below write', () => {
    const writer = { auth: { ...hello.auth, scopes: ['operator.write'] } };
    for (const sessionCap of ['view', 'suggest']) {
      expect(readNativeAttention({ auth: { ...writer.auth, sessionCap } }, gateway, true)).toMatchObject({
        progress: true, progressWrite: false,
      });
    }
    expect(readNativeAttention({ auth: { ...writer.auth, sessionCap: 'write' } }, gateway, true)?.progressWrite).toBe(true);
  });
  it.each(['https://elsewhere.test', 'https://gateway.test/?token=x', 'javascript:alert(1)',
    'https://token@gateway.test', 'http://gateway.test', 'https://gateway.test/#x'])('rejects %s', controlUiUrl => {
    expect(readNativeAttention({ ...hello, controlUiUrl }, gateway, true)?.controlUi).toBeUndefined();
  });
  it.each(['localhost', '127.0.0.1', '127.0.0.2', '[::1]'])('offers no Control UI on the loopback address %s', host => {
    const local = { ...hello, controlUiUrl: `http://${host}:18789/` };
    expect(readNativeAttention(local, `ws://${host}:18789/ws`, true)).toMatchObject({ controlUi: undefined });
  });
});
