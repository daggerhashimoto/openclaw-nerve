import { describe, expect, it } from 'vitest';
import { PANEL_WORDS, panelLoadOf, type PanelSource } from './panelLoad';

const CONNECTED = { cutSince: null, trying: false, slow: false };
const crons = (rest: Partial<PanelSource> = {}): PanelSource => ({ words: PANEL_WORDS.crons, known: false, ...rest });

describe('panelLoadOf', () => {
  it('says nothing about a load until it takes a while', () => {
    expect(panelLoadOf(crons(), CONNECTED)).toMatchObject({ state: 'quiet', readable: false, bar: true, title: '' });
    expect(panelLoadOf(crons(), { ...CONNECTED, slow: true })).toMatchObject({ state: 'loading', title: 'Loading crons', note: '' });
  });

  it('says why nothing could be shown, and offers another try', () => {
    const retry = () => {};
    expect(panelLoadOf({ words: PANEL_WORDS.memory('Atlas'), known: false, error: 'timeout after 10000ms', retry }, CONNECTED)).toMatchObject({
      state: 'failed', readable: false, title: "Atlas's memory did not load", note: 'The gateway took longer than 10 seconds to answer.', retry,
    });
  });

  it('keeps what is there when a reload fails, with the reason in one line', () => {
    expect(panelLoadOf(crons({ known: true, error: new Error('Timeout') }), CONNECTED)).toMatchObject({
      state: 'ready', readable: true, title: '', staleReason: 'The gateway took too long to answer.', staleWords: 'Could not refresh.',
    });
    expect(panelLoadOf(crons({ known: true, error: null }), CONNECTED).staleReason).toBeNull();
    expect(panelLoadOf({ words: PANEL_WORDS.tasks, known: true, error: 'HTTP 500' }, CONNECTED).staleWords).toBe('Could not refresh tasks.');
  });

  it('keeps everything readable without a connection, and claims no past where there is none', () => {
    const cut = { cutSince: '10:24', trying: false, slow: true };
    expect(panelLoadOf(crons({ known: true, error: 'x' }), cut)).toMatchObject({
      state: 'cut', readable: true, bar: true, title: 'Not connected since 10:24', note: 'This is how things were then. Nerve keeps trying.', staleReason: null,
    });
    expect(panelLoadOf(crons(), cut)).toMatchObject({ state: 'cut', readable: false, note: 'Nerve keeps trying.' });
    expect(panelLoadOf(crons({ known: true }), { ...cut, trying: true }).note).toBe('Trying now.');
  });

  it('hides the bar where the gateway does not offer the thing, connected or not', () => {
    expect(panelLoadOf(crons({ offered: false }), CONNECTED)).toMatchObject({
      state: 'absent', bar: false, title: 'Crons are not available here', note: 'The gateway you are connected to does not offer them.',
    });
    expect(panelLoadOf({ words: PANEL_WORDS.memory('Atlas'), offered: false, known: false }, { ...CONNECTED, cutSince: '10:24' }).note)
      .toBe('The gateway you are connected to does not offer it.');
  });
});
