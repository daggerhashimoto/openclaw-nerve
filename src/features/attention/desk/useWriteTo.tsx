import { useState } from 'react';
import { getSessionAgentId } from '@/features/sessions/sessionKeys';
import { WordButton } from '@/components/ui/WordButton';
import type { ReplyTarget } from '../today/buildDay';
import type { Today } from '../today/useToday';
import { useInlineReply } from '../useInlineReplies';
import { useDeskEnv } from './deskEnv';
import { ReplyField } from './ReplyField';
import { ReplyPanel } from './ReplyPanel';

interface WriteToProps {
  rowKey: string;
  target: ReplyTarget;
  today: Pick<Today, 'sentFrom' | 'markSent'>;
}

/** A message from a row to its agent: Nudge, or Ask for one that has ended, which goes to who started it. */
export function useWriteTo({ rowKey, target, today }: Partial<WriteToProps> & Pick<WriteToProps, 'rowKey' | 'today'>) {
  const { replies } = useDeskEnv();
  const [open, setOpen] = useState(false);
  const reply = useInlineReply(replies.store, target?.sessionKey, 'item');
  if (!target) return { word: null, field: null, panel: null };
  const name = replies.nameOf?.(target.sessionKey);
  return {
    word: <WordButton aria-expanded={open} onClick={() => setOpen(!open)}>{target.ask ? `Ask ${name ?? 'the one who started it'}` : 'Nudge'}</WordButton>,
    // Keyed by who it goes to: when a run ends and the message would go to its parent, an open draft clears
    // instead of reaching an agent nobody was writing to
    field: open && (
      <ReplyField
        key={target.sessionKey}
        config={replies}
        sessionKey={target.sessionKey}
        name={name}
        context={target.context}
        verb={target.ask ? 'Ask' : 'Nudge'}
        onSent={() => today.markSent(target.sessionKey, rowKey)}
        onClose={() => setOpen(false)}
      />
    ),
    panel: reply && today.sentFrom[target.sessionKey] === rowKey && (
      <ReplyPanel reply={reply} agentId={getSessionAgentId(reply.sessionKey) ?? undefined} name={name} onDismiss={() => replies.store.dismiss(reply.sessionKey)} />
    ),
  };
}
