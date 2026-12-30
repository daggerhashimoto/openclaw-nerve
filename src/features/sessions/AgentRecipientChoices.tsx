import { MenuChoice, MenuChoices } from '@/components/ui/Menu';

export interface AgentRecipient {
  sessionKey: string;
  name?: string;
  agentId?: string;
}

export function AgentRecipientChoices({ targets, value = '', onPick }: {
  targets: readonly AgentRecipient[];
  value?: string;
  onPick: (sessionKey: string) => void;
}) {
  return (
    <MenuChoices label="Who gets it" value={value} onValueChange={onPick}>
      {targets.map((one) => <MenuChoice key={one.sessionKey} value={one.sessionKey}>{one.name ?? one.agentId ?? one.sessionKey}</MenuChoice>)}
    </MenuChoices>
  );
}
