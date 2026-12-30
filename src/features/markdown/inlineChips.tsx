/* eslint-disable react-refresh/only-export-components -- one renderer helper beside the only chip it mounts */
import { useContext, useEffect, useState, type ReactNode } from 'react';
import { mentionTokens } from '@/features/chat/box/mentions';
import { useAgentIdentityIcon, type AgentIdentityIcon } from '@/features/identity/agentIdentity';
import { escapeRegex } from '@/lib/constants';
import { References, type ChipAgent } from './chipReferences';

/** The emoji or letters are drawn by the style sheet: whoever copies, quotes or searches the text finds only its words. */
function Mark({ text }: { text: string }) {
  return <span className="md-chip-face" data-mark={text} aria-hidden="true" />;
}

function AgentFace({ agent }: { agent: ChipAgent }) {
  const icon = useAgentIdentityIcon(agent.id);
  const [failedOf, setFailedOf] = useState<AgentIdentityIcon | null>(null);
  if (icon?.avatarUrl && failedOf !== icon) {
    return <img className="md-chip-face" src={icon.avatarUrl} alt="" draggable={false} onError={() => setFailedOf(icon)} />;
  }
  return <Mark text={icon?.emoji ?? agent.letters ?? (Array.from(agent.name.trim())[0]?.toUpperCase() || '?')} />;
}

/** One reference as it was written: a chip if somebody or something answers to it, plain words if not. */
function InlineChip({ word, label }: { word: string; label: ReactNode }) {
  const known = useContext(References);
  const name = word.slice(1).toLowerCase();
  const isSkill = word.startsWith('$');
  const wantSkills = isSkill ? known?.wantSkills : undefined;
  useEffect(() => wantSkills?.(), [wantSkills]);

  const skill = isSkill ? known?.skills.get(name) : undefined;
  if (skill) {
    return (
      <span className="md-chip md-chip-skill" title={skill.description || undefined}>
        {skill.emoji && <Mark text={skill.emoji} />}
        {label}
      </span>
    );
  }
  const agent = isSkill ? undefined : known?.agents.get(name);
  if (agent) return <span className="md-chip md-chip-agent" title={agent.name}><AgentFace agent={agent} />{label}</span>;
  return label;
}

interface InlineChipOptions {
  /** Draws words, with the matches of a search marked. */
  renderText: (text: string) => ReactNode;
  searchQuery?: string;
  /** What `carryLine` kept of the line the text goes on with: after a letter, a link or within a URL its first word is no reference. */
  before?: string;
  /** What `peekLine` saw of the line after the text: a name that goes on there is not the one the text ends with. */
  after?: string;
}

/** The @ and $ references of a text from parsed Markdown, found by the rules of the message box, with the words between them left as they are. */
export function renderInlineChips(text: string, { renderText, searchQuery = '', before = '', after = '' }: InlineChipOptions): ReactNode {
  let found = [...mentionTokens(before + text + after, { parsed: true })]
    .map(({ start, end }) => ({ start: start - before.length, end: end - before.length }))
    .filter(({ start, end }) => start >= 0 && end > start + 1 && end <= text.length);
  if (found.length > 0 && searchQuery.trim()) {
    // A match that runs over the edge of a reference is marked in one piece, so that reference stays plain
    const matches = [...text.matchAll(new RegExp(escapeRegex(searchQuery), 'gi'))].map((match) => ({ from: match.index, to: match.index + match[0].length }));
    found = found.filter(({ start, end }) => !matches.some(({ from, to }) => from < end && to > start && (from < start || to > end)));
  }
  if (found.length === 0) return renderText(text);

  const nodes: ReactNode[] = [];
  let taken = 0;
  for (const { start, end } of found) {
    if (start > taken) nodes.push(renderText(text.slice(taken, start)));
    const word = text.slice(start, end);
    nodes.push(<InlineChip key={`chip-${start}`} word={word} label={renderText(word)} />);
    taken = end;
  }
  if (taken < text.length) nodes.push(renderText(text.slice(taken)));
  return nodes;
}
