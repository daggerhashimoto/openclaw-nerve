import { describe, it, expect } from 'vitest';
import { readGatewayAttachmentPolicy } from './gatewayPolicy';

const MB = 1024 * 1024;

describe('readGatewayAttachmentPolicy', () => {
  it('reads the limits a current Gateway advertises in its connect reply', () => {
    const hello = {
      type: 'hello-ok',
      policy: { maxPayload: 25 * MB, tickIntervalMs: 15000, attachments: { maxBytes: 20 * MB, maxImageBytes: 6 * MB } },
    };

    expect(readGatewayAttachmentPolicy(hello)).toEqual({ maxBytes: 20 * MB, maxImageBytes: 6 * MB, maxPayload: 25 * MB });
  });

  it('is null for an older Gateway that omits policy.attachments, so the old way of sending files stays', () => {
    expect(readGatewayAttachmentPolicy({ type: 'hello-ok', policy: { maxPayload: 25 * MB } })).toBeNull();
    expect(readGatewayAttachmentPolicy({ type: 'hello-ok' })).toBeNull();
    expect(readGatewayAttachmentPolicy({ sessionId: 'x' })).toBeNull();
  });

  it('is null when the payload is not an object or the limit is not a positive number', () => {
    expect(readGatewayAttachmentPolicy(null)).toBeNull();
    expect(readGatewayAttachmentPolicy('hello')).toBeNull();
    expect(readGatewayAttachmentPolicy({ policy: { attachments: { maxBytes: 0 } } })).toBeNull();
    expect(readGatewayAttachmentPolicy({ policy: { attachments: { maxBytes: '20' } } })).toBeNull();
    expect(readGatewayAttachmentPolicy({ policy: { attachments: 'many' } })).toBeNull();
  });

  it('works out the image limit when the Gateway names only the file limit, and names no frame limit as null', () => {
    expect(readGatewayAttachmentPolicy({ policy: { attachments: { maxBytes: 20 * MB } } }))
      .toEqual({ maxBytes: 20 * MB, maxImageBytes: 6 * MB, maxPayload: null });
    expect(readGatewayAttachmentPolicy({ policy: { attachments: { maxBytes: 2 * MB } } }))
      .toEqual({ maxBytes: 2 * MB, maxImageBytes: 2 * MB, maxPayload: null });
  });
});
