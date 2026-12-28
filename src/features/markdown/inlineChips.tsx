/* eslint-disable react-refresh/only-export-components -- one renderer helper beside the only chips it mounts */
import { Fragment, useState, type ReactNode } from 'react';
import { mentionTokens } from '@/features/chat/box/mentions';
import { skillTokens } from '@/features/chat/box/skills';

export interface ChipAgent {
  id: string;
  name?: string;
}

export interface ChipSkill {
  name: string;
  emoji?: string;
  description?: string;
}

interface ChipHit {
  start: number;
  end: number;
  kind: 'agent' | 'skill';
  word: string;
}

const NO_AGENTS: ReadonlyMap<string, ChipAgent> = new Map();
const NO_SKILLS: ReadonlyMap<string, ChipSkill> = new Map();

/** Where an agent or a skill reference stands in the text, by the same rules the composer pills use. */
function chipHits(text: string, agents: ReadonlyMap<string, ChipAgent>, skills: ReadonlyMap<string, ChipSkill>): ChipHit[] {
  const hits: ChipHit[] = [];
  for (const token of mentionTokens(text)) {
    const word = text.slice(token.start, token.end);
    if (agents.has(word.slice(1).toLowerCase())) hits.push({ ...token, kind: 'agent', word });
  }
  for (const token of skillTokens(text)) {
    const word = text.slice(token.start, token.end);
    if (skills.has(word.slice(1).toLowerCase())) hits.push({ ...token, kind: 'skill', word });
  }
  hits.sort((left, right) => left.start - right.start);
  const kept: ChipHit[] = [];
  let taken = 0;
  for (const hit of hits) {
    if (kept.length > 0 && hit.start < taken) continue;
    kept.push(hit);
    taken = hit.end;
  }
  return kept;
}

/** A face for the named agent; its letter stands in until the picture arrives. */
function AgentChip({ agent, word, label }: { agent: ChipAgent; word: string; label: ReactNode }) {
  const [broken, setBroken] = useState(false);
  const title = agent.name ? '@' + agent.id + ' \u00b7 ' + agent.name : word;
  return (
    <span className="md-chip md-chip-agent" title={title}>
      {broken
        ? <span className="md-chip-seed" aria-hidden="true">{(agent.name || agent.id).trim().slice(0, 1).toUpperCase() || '?'}</span>
        : <img className="md-chip-icon" src={'/api/agent-avatar/' + encodeURIComponent(agent.id)} alt="" loading="lazy" onError={() => setBroken(true)} />}
      {label}
    </span>
  );
}

/** An emblem for the named skill. */
function SkillChip({ skill, word, label }: { skill: ChipSkill; word: string; label: ReactNode }) {
  const title = skill.description ? '$' + skill.name + ' \u00b7 ' + skill.description : word;
  return (
    <span className="md-chip md-chip-skill" title={title}>
      {skill.emoji ? <span className="md-chip-emoji" aria-hidden="true">{skill.emoji}</span> : null}
      {label}
    </span>
  );
}

/**
 * The @ agent and $ skill references of one text, drawn as chips, with the words
 * between them left to the plain renderer. Unknown names stay plain: only what
 * the fleet answers to wears a chip.
 */
export function renderInlineChips(
  text: string,
  options: {
    agents?: ReadonlyMap<string, ChipAgent>;
    skills?: ReadonlyMap<string, ChipSkill>;
    renderPlainText: (text: string) => ReactNode;
    /** Draws a chip's word, e.g. with search highlighting. */
    renderChipText?: (text: string) => ReactNode;
  },
): ReactNode {
  const { agents, skills, renderPlainText, renderChipText = (text: string) => text } = options;
  if ((!agents || agents.size === 0) && (!skills || skills.size === 0)) return renderPlainText(text);
  const hits = chipHits(text, agents ?? NO_AGENTS, skills ?? NO_SKILLS);
  if (hits.length === 0) return renderPlainText(text);
  const nodes: ReactNode[] = [];
  let taken = 0;
  hits.forEach((hit, index) => {
    if (hit.start > taken) nodes.push(<Fragment key={'t' + index}>{renderPlainText(text.slice(taken, hit.start))}</Fragment>);
    nodes.push(hit.kind === 'agent'
      ? <AgentChip key={'a' + index + '-' + hit.word} agent={(agents ?? NO_AGENTS).get(hit.word.slice(1).toLowerCase())!} word={hit.word} label={renderChipText(hit.word)} />
      : <SkillChip key={'s' + index + '-' + hit.word} skill={(skills ?? NO_SKILLS).get(hit.word.slice(1).toLowerCase())!} word={hit.word} label={renderChipText(hit.word)} />);
    taken = hit.end;
  });
  if (taken < text.length) nodes.push(<Fragment key="tail">{renderPlainText(text.slice(taken))}</Fragment>);
  return nodes;
}
