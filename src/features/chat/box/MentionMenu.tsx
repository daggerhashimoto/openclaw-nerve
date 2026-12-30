import { Sparkles } from 'lucide-react';
import { AgentKey } from '@/components/ui/AgentKey';
import type { MentionOption, MentionKind } from './mentions';
import { TokenMenu } from './TokenMenu';

interface MentionMenuProps {
  id: string;
  kind: MentionKind;
  status?: string;
  options: readonly MentionOption[];
  selected: number;
  onPick: (index: number) => void;
}

export function MentionMenu({ id, kind, status, options, selected, onPick }: MentionMenuProps) {
  const skills = kind === '$';
  return (
    <TokenMenu id={id} label={skills ? 'Skills' : 'Agent mentions'}>
      {status && <div role="status" className="slash-group type-small">{status}</div>}
      {options.map(({ id: name, name: description, letters, emoji }, index) => (
        <button
          key={name}
          id={`${id}-${index}`}
          type="button"
          role="option"
          aria-label={`${kind}${name}`}
          aria-selected={index === selected}
          tabIndex={-1}
          className="slash-row mention-row"
          onMouseDown={event => event.preventDefault()}
          onClick={() => onPick(index)}
        >
          {emoji ? <span className="mention-emblem" aria-hidden="true">{emoji}</span>
            : skills ? <Sparkles className="shrink-0" size={16} aria-hidden="true" />
            : <AgentKey size={22} decorative agentId={name} name={description} letters={letters} />}
          <span className="slash-name truncate">{kind}{name}</span>
          <span className="type-small truncate">{description}</span>
        </button>
      ))}
    </TokenMenu>
  );
}
