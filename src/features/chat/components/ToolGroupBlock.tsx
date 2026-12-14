import { lazy, Suspense, useState, useMemo, memo } from 'react';
import { ChevronDown, ChevronRight } from 'lucide-react';
import { Collapsible, CollapsibleTrigger, CollapsibleContent } from '@/components/ui/collapsible';
import { Pane } from '@/components/ui/Pane';
import { cn } from '@/lib/utils';
import { extractEditBlocks, extractWriteBlocks } from '../edit-blocks';
import type { ChatMsg, ToolGroupEntry } from '../types';
import { ToolResultText, ToolRowContent, toolRowButtonClass, toolRowClass, toolRowMatchClass } from './ToolRow';
import { SearchHighlight } from './SearchHighlight';

const DiffView = lazy(() => import('../DiffView').then((module) => ({ default: module.DiffView })));
const FileContentView = lazy(() =>
  import('../FileContentView').then((module) => ({ default: module.FileContentView })),
);

interface ToolGroupBlockProps {
  msg: ChatMsg;
  timeline?: boolean;
  index: number;
  isCollapsed: boolean;
  onToggleCollapse: (idx: number) => void;
  searchQuery?: string;
  /** This group is the current search match. */
  isCurrentMatch?: boolean;
}

/** Entry rows sit one step in from the group row so the pane column reads as a tree. */
const entryIndentClass = 'pl-6';

/** A single expandable tool entry within the group */
function ToolEntryRow({ entry, searchQuery, isCurrentMatch }: { entry: ToolGroupEntry; searchQuery?: string; isCurrentMatch?: boolean }) {
  const editBlocks = useMemo(() => extractEditBlocks(entry.rawText), [entry.rawText]);
  const writeBlocks = useMemo(() => extractWriteBlocks(entry.rawText), [entry.rawText]);
  // A diff is the point of opening the group, so an edit entry starts open; file previews and results stay folded
  const [expanded, setExpanded] = useState(() => editBlocks.length > 0);

  // Search reveal (#412): while the group is the current match, an entry whose result holds the
  // query opens, and folds back when the match moves on. Toggling it meanwhile makes it the operator's.
  const query = searchQuery?.trim() ? searchQuery.toLowerCase() : '';
  const revealFor = isCurrentMatch && query && entry.result?.toLowerCase().includes(query) ? query : null;
  const [handedOver, setHandedOver] = useState<{ reveal: string | null; done: boolean }>({ reveal: null, done: false });
  if (handedOver.reveal !== revealFor) setHandedOver({ reveal: revealFor, done: false });
  const revealed = revealFor !== null && !(handedOver.reveal === revealFor && handedOver.done);
  const open = revealed || expanded;
  const onOpenChange = (next: boolean) => {
    if (revealed) setHandedOver({ reveal: revealFor, done: true });
    setExpanded(next);
  };
  const hasExpandableContent = editBlocks.length > 0 || writeBlocks.length > 0 || entry.result !== undefined;

  // Entries with a diff, a file view or a result open; the rest are plain rows
  if (!hasExpandableContent) {
    return (
      <div className={cn(toolRowClass, entryIndentClass)}>
        <ToolRowContent state={entry.error ? 'error' : 'off'} text={entry.preview} renderText={(text) => <SearchHighlight text={text} query={searchQuery} />} />
      </div>
    );
  }

  return (
    <Collapsible open={open} onOpenChange={onOpenChange}>
      <CollapsibleTrigger className={cn(toolRowClass, toolRowButtonClass, entryIndentClass)}>
        <ToolRowContent
          state={entry.error ? 'error' : 'off'}
          text={entry.preview}
          expandable
          expanded={open}
          renderText={(text) => <SearchHighlight text={text} query={searchQuery} />}
        />
      </CollapsibleTrigger>
      <CollapsibleContent>
        {/* The diff or file preview first, then the result: a failed edit shows its error */}
        <div className="space-y-2 border-t border-border px-2.5 py-2 font-mono text-[0.8rem]">
          {editBlocks.length > 0 ? (
            <Suspense fallback={<div className="text-[0.8rem] text-muted-foreground">Loading diff</div>}>
              <div className="space-y-2">
                {editBlocks.map((block, i) => (
                  <DiffView key={i} oldText={block.oldText} newText={block.newText} filePath={block.filePath} />
                ))}
              </div>
            </Suspense>
          ) : writeBlocks.length > 0 ? (
            <Suspense fallback={<div className="text-[0.8rem] text-muted-foreground">Loading file preview</div>}>
              <div className="space-y-2">
                {writeBlocks.map((block, i) => (
                  <FileContentView key={i} content={block.content} filePath={block.filePath} />
                ))}
              </div>
            </Suspense>
          ) : null}
          {entry.result !== undefined && <ToolResultText text={entry.result} searchQuery={searchQuery} />}
        </div>
      </CollapsibleContent>
    </Collapsible>
  );
}

function ToolGroupBlockInner({ msg, timeline, index, isCollapsed, onToggleCollapse, searchQuery, isCurrentMatch }: ToolGroupBlockProps) {
  const timeStr = msg.timestamp.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
  const entries = msg.toolGroup || [];
  const count = entries.length;
  if (timeline) return <>{entries.map((entry, i) => (
    <ToolEntryRow key={entry.entryId ?? i} entry={entry} searchQuery={searchQuery} isCurrentMatch={isCurrentMatch} />
  ))}</>;
  const summary = entries.map((entry) => entry.preview).join(', ');

  return (
    <div className={cn('msg msg-tool relative max-w-full break-words', isCurrentMatch && toolRowMatchClass)}>
      <Collapsible open={!isCollapsed} onOpenChange={() => onToggleCollapse(index)}>
        <CollapsibleTrigger className={cn(toolRowClass, toolRowButtonClass)}>
          <Pane state="off" size="sm" />
          <span className="shrink-0 py-1.5 font-sans text-[0.867rem] text-foreground">
            Used {count} tool{count !== 1 ? 's' : ''}
          </span>
          <span className="min-w-0 flex-1 truncate py-1.5 text-muted-foreground">{isCollapsed ? summary : null}</span>
          <span className="shrink-0 tabular text-muted-foreground">{timeStr}</span>
          {isCollapsed
            ? <ChevronRight size={14} className="shrink-0 text-muted-foreground" aria-hidden="true" />
            : <ChevronDown size={14} className="shrink-0 text-muted-foreground" aria-hidden="true" />}
        </CollapsibleTrigger>
        <CollapsibleContent>
          <div className="divide-y divide-border border-t border-border">
            {entries.map((entry, i) => (
              <ToolEntryRow key={entry.preview + '-' + i} entry={entry} searchQuery={searchQuery} isCurrentMatch={isCurrentMatch} />
            ))}
          </div>
        </CollapsibleContent>
      </Collapsible>
    </div>
  );
}

/** Collapsible block displaying a group of consecutive tool calls. */
export const ToolGroupBlock = memo(ToolGroupBlockInner, (prev, next) => {
  if (prev.index !== next.index) return false;
  if (prev.onToggleCollapse !== next.onToggleCollapse) return false;
  if (prev.msg !== next.msg || prev.timeline !== next.timeline) return false;
  if (prev.isCollapsed !== next.isCollapsed) return false;
  if (prev.searchQuery !== next.searchQuery) return false;
  if (prev.isCurrentMatch !== next.isCurrentMatch) return false;
  return true;
});
