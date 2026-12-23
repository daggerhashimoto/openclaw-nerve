import { memo, useState } from 'react';
import { ArrowUp, ListTree, Pin } from 'lucide-react';
import { Menu, MenuContent, MenuItem, MenuLabel, MenuRule, MenuTrigger } from '@/components/ui/Menu';
import { ToolButton } from '@/components/ui/ToolButton';
import { formatClock } from '@/lib/timeWords';
import { turnTitle, type Turn } from '../transcript/turns';

export interface PromptsProps {
  /** Every turn that is loaded, the oldest first. */
  turns: readonly Turn[];
  pinned: ReadonlySet<string>;
  onGo: (turn: Turn) => void;
  /** Loads earlier messages. Not there when there are none. */
  onOlder?: () => void;
  loadingOlder?: boolean;
}

/** What was asked in this chat, as a list: pick one to go there. The pinned ones stand first. */
export const Prompts = memo(function Prompts({ turns, pinned, onGo, onOlder, loadingOlder = false }: PromptsProps) {
  const [open, setOpen] = useState(false);
  const asked = open ? turns.filter((turn) => turn.ask).reverse() : [];
  const kept = open ? turns.filter((turn) => pinned.has(turn.key)).reverse() : [];
  const item = (turn: Turn, icon?: typeof Pin) => (
    <MenuItem key={turn.key} icon={icon} side={<span className="type-mono">{formatClock(turn.at.getTime())}</span>} onSelect={() => onGo(turn)}>
      {turnTitle(turn) || 'A reply'}
    </MenuItem>
  );
  return (
    <Menu open={open} onOpenChange={setOpen}>
      <MenuTrigger>
        <ToolButton icon={ListTree} label="Prompts and pins" word={<span className="box-tool-word">Prompts</span>} title="Prompts and pins: go to what was asked" />
      </MenuTrigger>
      <MenuContent align="start" side="top" className="box-menu prompts-menu">
        {kept.length > 0 && <><MenuLabel>Pinned</MenuLabel>{kept.map((turn) => item(turn, Pin))}<MenuRule /></>}
        <MenuLabel>{asked.length > 0 ? 'Prompts, the latest first' : 'Nothing was asked here yet'}</MenuLabel>
        {asked.map((turn) => item(turn))}
        {onOlder && (
          <>
            <MenuRule />
            <MenuItem icon={ArrowUp} disabled={loadingOlder} onSelect={(event) => { event.preventDefault(); onOlder(); }}>
              {loadingOlder ? 'Loading earlier messages' : 'Load earlier messages'}
            </MenuItem>
          </>
        )}
      </MenuContent>
    </Menu>
  );
});
