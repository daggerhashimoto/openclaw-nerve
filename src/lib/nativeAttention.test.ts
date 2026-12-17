import { describe, expect, it } from 'vitest';
import { readNativeAttention } from './nativeAttention';

describe('native attention connection policy', () => {
  const hello = { auth: { method: 'token', role: 'operator', scopes: ['operator.read'] } };
  it('requires browser credentials and answered grants, not the relay device', () => {
    expect(readNativeAttention(hello, false)).toBeNull();
    expect(readNativeAttention({}, true)).toBeNull();
    expect(readNativeAttention({ auth: { ...hello.auth, method: 'device-token' } }, true)).toBeNull();
    expect(readNativeAttention(hello, true)).toEqual({
      progress: true, questions: false, requester: false,
    });
  });
});
