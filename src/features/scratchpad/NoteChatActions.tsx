import { useRef, useState } from 'react';
import { Menu, MenuContent, MenuTrigger } from '@/components/ui/Menu';
import { WordButton } from '@/components/ui/WordButton';
import { AgentRecipientChoices, type AgentRecipient } from '@/features/sessions/AgentRecipientChoices';

export interface NoteChatActionsProps {
  recipients?: readonly AgentRecipient[];
  onStageNote?: (id: string, sessionKey?: string) => Promise<boolean>;
}

export function NoteChatActions({ noteId, recipients = [], onStageNote }: NoteChatActionsProps & { noteId: string }) {
  const [working, setWorking] = useState(false);
  const [problem, setProblem] = useState<string>();
  const [portalContainer, setPortalContainer] = useState<HTMLDivElement | null>(null);
  const pending = useRef(false);
  if (!onStageNote) return null;

  const stage = async (sessionKey?: string) => {
    if (pending.current) return;
    pending.current = true;
    setWorking(true);
    setProblem(undefined);
    try {
      await onStageNote(noteId, sessionKey);
    } catch (error) {
      setProblem(error instanceof Error ? error.message : 'The note could not be added to the chat.');
    } finally {
      pending.current = false;
      setWorking(false);
    }
  };

  return (
    <div ref={setPortalContainer} className="mt-[0.4rem] type-small">
      <div className="flex flex-wrap items-center gap-x-[0.9333rem]">
        <WordButton disabled={working} onClick={() => void stage()}>Attach as context</WordButton>
        <Menu>
          <MenuTrigger disabled={working || recipients.length === 0}>
            <WordButton title={recipients.length ? 'Pick an agent, then review and send in chat' : 'No agent chats are available'}>Send to agent</WordButton>
          </MenuTrigger>
          <MenuContent portalContainer={portalContainer}>
            <AgentRecipientChoices targets={recipients} onPick={(key) => void stage(key)} />
          </MenuContent>
        </Menu>
      </div>
      {problem && <p role="alert" className="pt-[0.2667rem] text-red-text">{problem}</p>}
    </div>
  );
}
