/** Tests for the opening context of answered calls and call backs, and the note when an answered call never connects. */
import { describe, expect, it } from 'vitest';
import { buildCallBackOpening, buildFailedAnswerNote, buildIncomingCallOpening } from './opening';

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

describe('failed answer note', () => {
  it('tells the agent the operator picked up, why the line failed, and to send the message itself', () => {
    const text = buildFailedAnswerNote('Microphone access was denied.\nAllow it for this site.');
    expect(text).toMatch(/not typed by the operator/);
    expect(text).toMatch(/picked up your call/);
    expect(text).toContain('the voice line failed: "Microphone access was denied. Allow it for this site."');
    expect(text).toMatch(/No call took place/);
    expect(text).toMatch(/Send the essentials of what you called about as a message/);
    expect(text).toMatch(/do not call again right away/);
  });

  it('says the call ended first when the screen showed no error', () => {
    const text = buildFailedAnswerNote(null);
    expect(text).toMatch(/picked up your call/);
    expect(text).toMatch(/ended before the voice line connected/);
    expect(text).not.toContain('failed');
    expect(text).toMatch(/Send the essentials/);
  });

  it('caps a long error', () => {
    expect(buildFailedAnswerNote('x'.repeat(2000)).length).toBeLessThan(900);
  });
});
