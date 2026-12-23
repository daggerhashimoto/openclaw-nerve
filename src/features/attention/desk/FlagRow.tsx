import { Button } from '@/components/ui/button';
import { getSessionAgentId } from '@/features/sessions/sessionKeys';
import { KeyHint } from '../KeyHint';
import { useHints, useItemCommands } from '../triage';
import { useDeskEnv } from './deskEnv';
import { flagNavKey, type Flag } from './flags';
import { RowKey } from './RowFrame';

/** An agent raised its hand in a chat, with a note. All there is to do about it is in that chat. */
export function FlagRow({ flag }: { flag: Flag }) {
  const { person, chatOf, showChat, onOpen, chatOpen } = useDeskEnv();
  const navKey = flagNavKey(flag.key);
  const hints = useHints(navKey);
  const agent = person(getSessionAgentId(flag.key) ?? undefined);
  const chat = chatOf(flag.key);
  useItemCommands(navKey, (command) => {
    if (command === 'open') onOpen({ type: 'session', key: flag.key });
    else if (command === 'chat' || command === 'primary' || command === 'toggle') showChat(flag.key);
    else return false;
    return true;
  });
  return (
    <div className="desk-item" data-testid="attention-flag" data-stands={`flag ${flag.key}`} data-nav-key={navKey} data-nav-current={hints || undefined}>
      <div className="desk-row">
        <button type="button" data-nav-head="" className="desk-row-head" onClick={() => showChat(flag.key)}>
          <RowKey person={agent} state="operator" />
          <span className="desk-row-words">
            <span className="desk-row-title">{flag.note}</span>
            <span className="desk-row-line type-small">{[flag.label, chat.main ? agent?.name : chat.title].filter(Boolean).join(', ')}</span>
          </span>
        </button>
        <span className="desk-row-controls">
          <span className="desk-row-main">
            <Button size="row" aria-expanded={chatOpen === flag.key} onClick={() => showChat(flag.key)}>{chatOpen === flag.key ? 'Close' : 'Open'}<KeyHint show={hints} k="a" /></Button>
          </span>
        </span>
      </div>
    </div>
  );
}
