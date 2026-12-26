import { ChevronRight } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { useDeskEnv } from './deskEnv';

/** Opens a chat beside the Desk, and closes it again. The key `v` does the same for the item in focus. */
export function ShowChat({ sessionKey, size }: { sessionKey: string | undefined; size?: 'row' }) {
  const { chatOpen, showChat, compact } = useDeskEnv();
  if (!sessionKey) return null;
  const open = chatOpen === sessionKey;
  return (
    <Button size={size} className="desk-show-chat" aria-label={open ? 'Hide the chat' : 'Show the chat'} aria-expanded={compact ? undefined : open} data-stands="" data-show-chat={sessionKey} onClick={() => showChat(sessionKey)}>
      {open ? 'Hide' : 'Show'}
      <ChevronRight aria-hidden="true" />
    </Button>
  );
}
