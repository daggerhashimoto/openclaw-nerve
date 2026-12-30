import { useCallback, useId, useMemo, useState, type KeyboardEvent } from 'react';
import { applyMention, filterMentions, getMentionQuery, isSkillName, type MentionOption, type MentionQuery } from '@/features/chat/box/mentions';
import { useSkills } from '@/features/workspace/hooks/useSkills';

interface UseMentionMenuParams {
  agents: readonly MentionOption[];
  agentId?: string | null;
  enabled?: boolean;
  read: () => { text: string; caret: number; caretEnd?: number };
  apply: (next: { text: string; caret: number }) => void;
}

/** The native field owns the draft. The menu only replaces the token under a lone caret. */
export function useMentionMenu({ agents, agentId, enabled = true, read, apply }: UseMentionMenuParams) {
  const id = useId();
  const [query, setQuery] = useState<MentionQuery | null>(null);
  const [dismissed, setDismissed] = useState(false);
  // Null until a row was chosen by letters, an arrow or the button that opened the menu
  const [index, setIndex] = useState<number | null>(null);
  const kind = query?.kind ?? '@';
  const active = enabled && query !== null && !dismissed;
  const catalog = useSkills(agentId ?? '', { active: active && kind === '$' && Boolean(agentId) });
  const showSkills = active && kind === '$' && agentId && !catalog.unavailable && !catalog.error;
  const skills = useMemo(() => showSkills ? catalog.skills
    .filter(skill => skill.eligible && !skill.disabled && !skill.blockedByAllowlist && isSkillName(skill.name))
    .map(skill => ({ id: skill.name, name: skill.description })) : [], [showSkills, catalog.skills]);
  const options = useMemo(() => active ? filterMentions(query.query, kind === '@' ? agents : skills) : [],
    [active, agents, kind, query, skills]);
  // A dollar alone is as likely a price as a skill, so no row is chosen for it yet
  const undecided = kind === '$' && !query?.query && index === null;
  const selected = undecided ? -1 : Math.min(index ?? 0, Math.max(0, options.length - 1));
  const open = active && (kind === '$' || options.length > 0 || !query.query);
  const status = options.length ? undefined : kind === '@' ? 'No agents available'
    : !agentId || catalog.unavailable || catalog.error ? 'Skills unavailable'
      : !catalog.known || catalog.isLoading ? 'Loading skills…'
        : query?.query ? 'No matching skills' : 'No available skills';

  const reset = useCallback(() => {
    setQuery(null);
    setDismissed(false);
    setIndex(null);
  }, []);
  const dismiss = useCallback(() => setDismissed(true), []);
  const sync = useCallback((text: string, caret: number, reopen = false) => {
    const next = enabled ? getMentionQuery(text, caret) : null;
    if (!reopen && query?.kind === next?.kind && query?.start === next?.start && query?.query === next?.query) return;
    setQuery(next);
    setDismissed(false);
    setIndex(reopen ? 0 : null);
  }, [enabled, query]);

  const pick = (at: number) => {
    const option = options[at];
    if (!open || !option) return;
    const field = read();
    if (field.caretEnd !== undefined && field.caretEnd !== field.caret) return;
    const current = getMentionQuery(field.text, field.caret);
    if (!current || current.start !== query.start || current.kind !== kind || current.query !== query.query) return;
    apply(applyMention(field.text, current, option.id));
    // A comma directly after a completed token leaves the caret at its end, still in that token.
    setQuery({ ...current, query: option.id });
    setDismissed(true);
    setIndex(null);
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    const field = read();
    const liveQuery = query ?? (enabled ? getMentionQuery(field.text, field.caret) : null);
    const liveKind = liveQuery?.kind ?? kind;
    const liveActive = enabled && liveQuery !== null && !dismissed;
    const liveOptions = liveActive ? filterMentions(liveQuery.query, liveKind === '@' ? agents : skills) : [];
    if (!liveActive && !open) return false;
    if (event.key === 'Escape') {
      event.preventDefault();
      dismiss();
      return true;
    }
    if (event.shiftKey || event.altKey || event.metaKey || event.ctrlKey) return false;
    if (field.caretEnd !== undefined && field.caretEnd !== field.caret) return false;
    if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
      event.preventDefault();
      const count = liveOptions.length || options.length;
      if (count) setIndex(event.key === 'ArrowUp' ? (Math.max(selected, 0) - 1 + count) % count : (selected + 1) % count);
      return true;
    }
    if (event.key !== 'Enter' && event.key !== 'Tab') return false;
    // Nothing chosen, or a word that is no skill (`$path`): Enter sends what is written
    const settled = kind === '$' && catalog.known && !catalog.isLoading && !options.length && Boolean(query?.query);
    if (event.key === 'Enter' && (settled || (undecided && options.length > 0))) return false;
    event.preventDefault();
    if (!event.repeat) pick(Math.max(selected, 0));
    return true;
  };

  return { id, kind, status, options, open, selected, sync, dismiss, pick, handleKeyDown, reset };
}
