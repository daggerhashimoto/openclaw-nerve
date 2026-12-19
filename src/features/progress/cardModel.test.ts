import { describe, expect, it } from 'vitest';
import { parseProgressCard, progressTarget, summarizeProgress } from './cardModel';

const key = 'agent:main:main';
const base = { sessionKey: key, revision: 4 };
const parse = (changes: Record<string, unknown>) => parseProgressCard({ ...base, ...changes }, key);

describe('OpenClaw progress snapshots', () => {
  it('keeps measured work separate from ordered phases', () => {
    const card = parse({
      markdown: '<progress aria-label="Tests finished · 12/30" value="12" max="30"></progress>\n\n**Two failures**',
      steps: [
        { step: 'Prepare', status: 'completed' },
        { step: 'Run smoke tests', status: 'pending' },
        { step: 'Run the suite', status: 'in_progress' },
      ],
    })!;
    expect(card.measure).toEqual({ value: 12, max: 30, label: 'Tests finished · 12/30' });
    expect(card.note).toBe('**Two failures**');
    expect(summarizeProgress(card)).toMatchObject({ done: 1, complete: false, headline: 'Run the suite' });
  });

  it('does not infer task completion from a full bar or an empty list', () => {
    const card = parse({ markdown: '<progress max="8" value="8" aria-label="Files read"></progress>' })!;
    expect(summarizeProgress(card)).toMatchObject({ complete: false, done: 0, current: undefined, headline: 'Files read · 8/8' });
    const note = parse({ markdown: '**Waiting on review**\n\nDetails', steps: [] })!;
    expect(summarizeProgress(note)).toMatchObject({ complete: false, headline: 'Waiting on review' });
  });

  it.each(['"', "'"])('extracts a count even when a label includes a quoted > with %s', quote => {
    const card = parse({ markdown: '<progress aria-label=' + quote + 'Files > 1MB' + quote + ' max="4" value="1"></progress>\nReviewing' });
    expect(card?.measure).toEqual({ label: 'Files > 1MB', value: 1, max: 4 });
    expect(card?.note).toBe('Reviewing');
  });

  it('keeps references readable when the note is collapsed', () => {
    const card = parse({ markdown: '### [PR #120](https://example.org) <b>ready</b>\nNext line' })!;
    expect(summarizeProgress(card).headline).toBe('PR #120 ready');
    expect(summarizeProgress(parse({ markdown: '<br>' })!).headline).toBe('Progress updated');
  });

  it('uses the next pending step and only completes a fully checked plan', () => {
    const steps = [{ step: 'First', status: 'completed' }, { step: 'Next', status: 'pending' }];
    expect(summarizeProgress(parse({ steps })!)).toMatchObject({ complete: false, headline: 'Next' });
    steps[1].status = 'completed';
    expect(summarizeProgress(parse({ steps })!)).toMatchObject({ complete: true, headline: 'All steps complete', done: 2 });
  });

  it.each(['max="0" value="0"', 'value="NaN" max="5"', 'max="4" value="5"', 'max="4" value="-1"', 'max="5"'])(
    'preserves the note without inventing a count for %s', attrs => {
      const card = parse({ markdown: '<progress ' + attrs + '></progress>\nStill checking' });
      expect(card?.note).toBe('Still checking');
      expect(card?.measure).toBeUndefined();
    });

  it('only accepts complete, current, well formed snapshots for this session', () => {
    const step = { step: 'Check', status: 'pending' };
    for (const invalid of [
      { sessionKey: 'another' }, { revision: 0 }, { revision: 2.5 }, { expiresAt: Date.now() - 1 },
      { expiresAt: 'invalid' }, { steps: [step, null] }, { steps: Array(51).fill(step) },
      { steps: [{ ...step, step: ' ' }] }, { steps: [{ ...step, step: 'a'.repeat(513) }] },
      { steps: [{ ...step, status: 'failed' }] }, { steps: 'not a list' },
    ]) {
      expect(parse({ markdown: 'Note', ...invalid })).toBeNull();
    }
    expect(parse({ markdown: '  ', steps: [] })).toBeNull();
    expect(parse({ plan: [step] })).toBeNull();
    expect(parse({ steps: Array(50).fill(step) })?.steps).toHaveLength(50);
  });

  it('preserves a raw session owner in requests, even when two display keys match', () => {
    const qualified = 'agent:research:global';
    expect(progressTarget('global', 'research')).toEqual({
      key: qualified, params: { sessionKey: 'global', agentId: 'research' },
    });
    expect(progressTarget(qualified, 'research')).toEqual({ key: qualified, params: { sessionKey: qualified } });
  });
});
