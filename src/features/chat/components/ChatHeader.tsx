import type { ReactNode } from 'react';
import { ChevronDown, ChevronUp, PanelLeft, Phone, RotateCcw, Search } from 'lucide-react';
import { RuleNode } from '@/components/ui/Diamond';
import { ToolButton } from '@/components/ui/ToolButton';
import { useGatewayLacks } from '@/lib/gatewayMethods';

interface ChatHeaderProps {
  /** The chat's own name, or the agent's in its main chat. */
  title: string;
  /** What kind of chat it is: "Main chat", "Ada, cron". */
  kind?: string;
  /** Who a call goes to. */
  agentName?: string;
  onSearch?: () => void;
  searching?: boolean;
  /** Opens a realtime voice call with the agent of this chat. */
  onCall?: () => void;
  onReset?: () => void;
  /** The commands this chat has running in the background, behind a button of their own. */
  processes?: ReactNode;
  /** The model and effort menus, until they stand in the message box. */
  menus?: ReactNode;
  /** Brings the files back when they are put away. */
  onToggleFileBrowser?: () => void;
  isFileBrowserCollapsed?: boolean;
  /** On phones the top bar can be put away. */
  onToggleMobileTopBar?: () => void;
  isMobileTopBarHidden?: boolean;
}

/** The head of a chat, 60 high: its name, what it is, and what can be done with it. */
export function ChatHeader({
  title, kind, agentName = 'the agent', onSearch, searching = false, onCall, onReset, processes, menus,
  onToggleFileBrowser, isFileBrowserCollapsed = true, onToggleMobileTopBar, isMobileTopBarHidden = false,
}: ChatHeaderProps) {
  // Tools whose gateway method is known to be absent are not offered at all
  const resetAbsent = useGatewayLacks('sessions.reset');
  const callAbsent = useGatewayLacks('talk.catalog', 'talk.client.create');
  return (
    <header data-column-head className="column-head chat-head">
      {onToggleMobileTopBar && (
        <ToolButton icon={isMobileTopBarHidden ? ChevronDown : ChevronUp} label={isMobileTopBarHidden ? 'Show the top bar' : 'Hide the top bar'} onClick={onToggleMobileTopBar} />
      )}
      {onToggleFileBrowser && (
        <ToolButton icon={PanelLeft} label={isFileBrowserCollapsed ? 'Show files' : 'Hide files'} title={`${isFileBrowserCollapsed ? 'Show' : 'Hide'} files (Ctrl+B)`} className="ml-[-0.6rem]" data-files-tool onClick={onToggleFileBrowser} />
      )}
      <h1 className="type-title min-w-0 truncate" title={title}>{title}</h1>
      {kind && <span className="chat-kind type-small truncate" title={kind}>{kind}</span>}
      <div className="chat-tools">
        {menus}
        {processes}
        {onSearch && <ToolButton icon={Search} label="Search this chat" title="Search this chat (Ctrl+F)" pressed={searching || undefined} onClick={onSearch} />}
        {onCall && !callAbsent && <ToolButton icon={Phone} label={`Call ${agentName}`} data-testid="chat-call-button" onClick={onCall} />}
        {onReset && !resetAbsent && <ToolButton icon={RotateCcw} label="Reset the chat" title="Reset the chat and start fresh" onClick={() => onReset()} />}
      </div>
      <RuleNode className="center-node under-strip top-[calc(100%-0.5px)]" />
    </header>
  );
}
