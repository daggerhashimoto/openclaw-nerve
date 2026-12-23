/** What the page of skills says: why a skill is not ready, what it needs, and where it comes from. */

import { searchWords, findWords } from '@/features/memory/notesSearch';
import { joinWords } from '@/lib/text/lists';
import type { Skill } from '../hooks/useSkills';

const SYSTEMS: Readonly<Record<string, string>> = { darwin: 'macOS', macos: 'macOS', win32: 'Windows', windows: 'Windows', linux: 'Linux' };
const systemName = (os: string) => SYSTEMS[os.toLowerCase()] ?? os;
const areOrIs = (names: readonly string[]) => (names.length === 1 ? 'is' : 'are');

/** Every reason a skill is not ready, each as a sentence of its own. */
export function reasonsNotReady(skill: Skill): string[] {
  if (skill.eligible) return [];
  const { bins = [], anyBins = [], env = [], config = [], os = [] } = skill.missing ?? {};
  const reasons: string[] = [];
  if (bins.length > 0) reasons.push(`${joinWords(bins)} ${areOrIs(bins)} not installed`);
  if (anyBins.length > 0) reasons.push(anyBins.length === 1 ? `${anyBins[0]} is not installed` : `None of ${joinWords(anyBins)} is installed`);
  if (env.length > 0) reasons.push(`${joinWords(env)} ${areOrIs(env)} not set`);
  if (config.length > 0) reasons.push(`${joinWords(config)} ${areOrIs(config)} not set in the config`);
  if (os.length > 0) reasons.push(`Only runs on ${joinWords(os.map(systemName))}`);
  if (skill.blockedByAllowlist) reasons.push('Blocked by the allowlist');
  if (skill.disabled) reasons.push('Turned off in the config');
  return reasons.length > 0 ? reasons : ['The gateway does not say why'];
}

/** The first reason in a line about several skills. One that does not name a thing says whose it is. */
export function reasonInAList(skill: Skill): string {
  const [reason] = reasonsNotReady(skill);
  const named = [...(skill.missing?.bins ?? []), ...(skill.missing?.anyBins ?? []), ...(skill.missing?.env ?? []), ...(skill.missing?.config ?? [])].some((name) => reason.includes(name));
  return named ? reason : `${skill.name}: ${reason.charAt(0).toLowerCase()}${reason.slice(1)}`;
}

export interface SkillNeed {
  /** Names of programs, variables and settings. */
  names: string[];
  /** Any one of them does. */
  anyOne: boolean;
  where: string;
}

export function needsOf(skill: Skill): SkillNeed[] {
  const { bins = [], anyBins = [], env = [], config = [], os = [] } = skill.missing ?? {};
  const machine = 'on the machine the gateway runs on';
  return [
    { names: bins, anyOne: false, where: machine },
    { names: anyBins, anyOne: anyBins.length > 1, where: machine },
    { names: env, anyOne: false, where: 'in the environment' },
    { names: config, anyOne: false, where: 'in the config' },
    { names: os.map(systemName), anyOne: os.length > 1, where: machine },
  ].filter((need) => need.names.length > 0);
}

const SOURCES: Readonly<Record<string, string>> = {
  'openclaw-bundled': 'Bundled with OpenClaw',
  'openclaw-workspace': 'This workspace',
  'openclaw-managed': 'Installed for every agent on the gateway',
  'openclaw-extra': 'An extra folder named in the config',
  'agents-skills-project': 'The .agents folder of this workspace',
  'agents-skills-personal': 'The .agents folder in the home folder',
};

/** Where a skill comes from. A source this Nerve does not know is shown as the gateway calls it. */
export function sourceOf(skill: Skill): string {
  return SOURCES[skill.source] ?? skill.source;
}

/** Whether a search finds a skill, by its name, what it does, or why it is not ready. */
export function matchesSkill(skill: Skill, search: string): boolean {
  const words = searchWords(search);
  return words.length === 0 || findWords([skill.name, skill.description, ...reasonsNotReady(skill)].join('\n'), words) !== null;
}
