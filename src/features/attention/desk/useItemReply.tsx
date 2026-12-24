import { useState } from 'react';
import { useComposerField } from '../triage';
import type { AttentionItem } from '../types';
import { useInlineReply, useReplyBusy } from '../useInlineReplies';
import { useDeskEnv } from './deskEnv';
import { ReplyField, type ReplyFieldProps } from './ReplyField';
import { ReplyPanel } from './ReplyPanel';

/**
 * A reply from an item into its chat. The words belong to the item: opening another field closes this one
 * and keeps them. What the agent answers shows under the item, whatever the item turns into meanwhile.
 */
export function useItemReply(item: AttentionItem) {
  const { replies, person } = useDeskEnv();
  const { sessionKey } = item.detail;
  const reply = useInlineReply(replies.store, sessionKey, 'item');
  const busy = useReplyBusy(replies.store, sessionKey);
  const [ownOpen, setOwnOpen] = useState(false);
  const managed = useComposerField(item.key, 'reply');
  const open = Boolean(sessionKey) && (managed ? managed.open : ownOpen);
  const setOpen = managed ? managed.setOpen : setOwnOpen;
  const name = person(item.ownerId)?.name ?? (sessionKey ? replies.nameOf?.(sessionKey) : undefined);
  return {
    enabled: Boolean(sessionKey),
    open,
    busy,
    setOpen: (value: boolean) => setOpen(value),
    field: (options: Pick<ReplyFieldProps, 'main' | 'focus'> & { stays?: boolean } = {}) => sessionKey && (
      <ReplyField
        config={replies}
        sessionKey={sessionKey}
        name={name}
        main={options.main}
        focus={options.focus}
        onClose={options.stays ? undefined : () => setOpen(false)}
        held={managed ? { draft: managed.draft, setDraft: managed.setDraft } : undefined}
      />
    ),
    panel: reply && <ReplyPanel reply={reply} name={name} agentId={item.ownerId} onDismiss={() => replies.store.dismiss(reply.sessionKey)} />,
  };
}
