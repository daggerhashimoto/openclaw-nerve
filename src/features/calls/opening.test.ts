/** Tests for the opening context of answered calls and call backs. */
import { describe, expect, it } from 'vitest';
import { buildCallBackOpening, buildIncomingCallOpening } from './opening';

describe('call opening context', () => {
  it('tells the model why it called and to speak first', () => {
    const text = buildIncomingCallOpening('  The deploy\nis blocked.  ');
    expect(text).toMatch(/not spoken by the operator/);
    expect(text).toContain('Why you called: "The deploy is blocked."');
    expect(text).toMatch(/straight to the point/);
  });

  it('frames a call back about a missed call', () => {
    const text = buildCallBackOpening('Disk almost full');
    expect(text).toMatch(/calling you back/);
    expect(text).toContain('"Disk almost full"');
  });

  it('caps a long reason', () => {
    expect(buildIncomingCallOpening('x'.repeat(2000)).length).toBeLessThan(900);
  });
});
