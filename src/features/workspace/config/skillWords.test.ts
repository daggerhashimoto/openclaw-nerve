import { describe, expect, it } from 'vitest';
import type { Skill, SkillMissing } from '../hooks/useSkills';
import { matchesSkill, needsOf, reasonInAList, reasonsNotReady, sourceOf } from './skillWords';

const skill = (rest: Partial<Skill> = {}): Skill => ({
  name: 'video', description: 'Pulls still pictures out of a video', emoji: '', eligible: false, disabled: false, blockedByAllowlist: false,
  source: 'openclaw-bundled', bundled: true, ...rest,
});

describe('why a skill is not ready', () => {
  it.each<[SkillMissing, string]>([
    [{ bins: ['ffmpeg'] }, 'ffmpeg is not installed'],
    [{ bins: ['ffmpeg', 'sox'] }, 'ffmpeg and sox are not installed'],
    [{ anyBins: ['chromium', 'google-chrome'] }, 'None of chromium and google-chrome is installed'],
    [{ anyBins: ['chromium'] }, 'chromium is not installed'],
    [{ env: ['SPEECH_API_KEY'] }, 'SPEECH_API_KEY is not set'],
    [{ env: ['ID', 'SECRET'] }, 'ID and SECRET are not set'],
    [{ config: ['channels.slack'] }, 'channels.slack is not set in the config'],
    [{ os: ['darwin'] }, 'Only runs on macOS'],
    [{ os: ['darwin', 'win32'] }, 'Only runs on macOS and Windows'],
  ])('%o', (missing, reason) => {
    expect(reasonsNotReady(skill({ missing }))).toEqual([reason]);
  });

  it('is said for a blocked and for a disabled one', () => {
    expect(reasonsNotReady(skill({ blockedByAllowlist: true }))).toEqual(['Blocked by the allowlist']);
    expect(reasonsNotReady(skill({ disabled: true }))).toEqual(['Turned off in the config']);
  });

  it('has every reason there is, each on its own', () => {
    expect(reasonsNotReady(skill({ missing: { bins: ['ffmpeg'], env: ['KEY'], config: [], os: ['linux'] }, disabled: true, blockedByAllowlist: true }))).toEqual([
      'ffmpeg is not installed', 'KEY is not set', 'Only runs on Linux', 'Blocked by the allowlist', 'Turned off in the config',
    ]);
  });

  it('is never left empty, and never said of one that is ready', () => {
    expect(reasonsNotReady(skill())).toEqual(['The gateway does not say why']);
    expect(reasonsNotReady(skill({ eligible: true, missing: { bins: ['ffmpeg'] } }))).toEqual([]);
  });

  it('says whose it is in a line about several skills, where the reason names nothing', () => {
    expect(reasonInAList(skill({ missing: { bins: ['ffmpeg'] } }))).toBe('ffmpeg is not installed');
    expect(reasonInAList(skill({ name: 'notes', missing: { os: ['darwin'] } }))).toBe('notes: only runs on macOS');
    expect(reasonInAList(skill({ name: 'weather', disabled: true }))).toBe('weather: turned off in the config');
  });
});

describe('what a skill needs and where it comes from', () => {
  it('names each thing with its place', () => {
    expect(needsOf(skill({ missing: { anyBins: ['chromium', 'google-chrome'], env: ['KEY'] } }))).toEqual([
      { names: ['chromium', 'google-chrome'], anyOne: true, where: 'on the machine the gateway runs on' },
      { names: ['KEY'], anyOne: false, where: 'in the environment' },
    ]);
    expect(needsOf(skill({ disabled: true }))).toEqual([]);
  });

  it('has words for the known sources, and shows an unknown one as it is called', () => {
    expect(sourceOf(skill())).toBe('Bundled with OpenClaw');
    expect(sourceOf(skill({ source: 'openclaw-workspace' }))).toBe('This workspace');
    expect(sourceOf(skill({ source: 'my-plugin' }))).toBe('my-plugin');
  });
});

describe('a search', () => {
  it.each([['VIDEO'], ['still pictures'], ['ffmpeg'], ['installed video'], [''], ['  ']])('finds it by %j', (search) => {
    expect(matchesSkill(skill({ missing: { bins: ['ffmpeg'] } }), search)).toBe(true);
  });
  it('needs every word', () => {
    expect(matchesSkill(skill({ missing: { bins: ['ffmpeg'] } }), 'video mail')).toBe(false);
  });
});
