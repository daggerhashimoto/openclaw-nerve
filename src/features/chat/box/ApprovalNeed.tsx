import { useEffect, useState } from 'react';
import { AgentKey } from '@/components/ui/AgentKey';
import { Button } from '@/components/ui/button';
import { Lamp } from '@/components/ui/Lamp';
import { TimeLeft } from '@/components/ui/TimeLeft';
import { CommandOk, PluginOk } from '@/features/approvals/ApprovalControls';
import { endWords, type WaitingApproval } from '@/features/approvals/chatApprovals';
import type { CommandControl } from '@/features/approvals/useCommandOk';
import { usePluginReview, usePluginReviewKey } from '@/features/approvals/usePluginReview';
import type { ApprovalDecision, EndedApproval } from '@/features/attention/execApprovals';
import type { NativeApproval } from '@/features/attention/nativeApproval';
import { WaitingArrows } from '@/features/questions/QuestionControls';
import { UNDO_MS } from '@/lib/motion';
import { BoxRow } from './BoxRow';
import { NeedFrame, type BoxAgent } from './NeedFrame';

interface Place {
  at: number;
  count: number;
  show: (at: number) => void;
}

interface ApprovalNeedProps {
  agent: BoxAgent;
  waiting: WaitingApproval;
  /** Decides on the command, when it is one. */
  command: CommandControl | null;
  onDecide: (decision: ApprovalDecision) => void;
  place: Place;
  reloadPlugins: () => void;
}

/** A command or a plugin that waits for an OK, at the top of the box. */
export function ApprovalNeed({ agent, waiting, command, onDecide, place, reloadPlugins }: ApprovalNeedProps) {
  if (waiting.kind === 'plugin') return <PluginNeed agent={agent} plugin={waiting.plugin} place={place} reload={reloadPlugins} />;
  const title = `${agent.name} wants to run a command`;
  return (
    <NeedFrame
      agent={agent}
      state="operator"
      title={title}
      aria-label={title}
      // Escape from here stops nothing: the agent waits for an answer
      data-owns-escape=""
      aside={<><TimeLeft until={waiting.command.expiresAt} /><WaitingArrows {...place} what="command" /></>}
    >
      <CommandOk key={waiting.id} approval={waiting.command} busy={command?.busy} error={command?.error} onDecide={onDecide} />
    </NeedFrame>
  );
}

function PluginNeed({ plugin, reload, ...props }: { agent: BoxAgent; plugin: NativeApproval; place: Place; reload: () => void }) {
  return <PluginFrame key={usePluginReviewKey(plugin)} plugin={plugin} reload={reload} {...props} />;
}

function PluginFrame({ agent, plugin, place, reload }: { agent: BoxAgent; plugin: NativeApproval; place: Place; reload: () => void }) {
  const control = usePluginReview(plugin, reload);
  if (!control.visible) return null;
  return (
    <NeedFrame
      agent={agent}
      state="operator"
      title={plugin.title}
      aria-label={plugin.title}
      data-owns-escape=""
      aside={<><TimeLeft until={plugin.expires} /><WaitingArrows {...place} what="request" /></>}
    >
      <PluginOk plugin={plugin} control={control} />
    </NeedFrame>
  );
}

/** The OK as one line, while the question behind it was brought to the front. */
export function FoldedApproval({ agent, waiting, onOpen }: { agent: BoxAgent; waiting: WaitingApproval; onOpen: () => void }) {
  return (
    <BoxRow
      size={44}
      label="Waits for your OK"
      mark={<AgentKey name={agent.name} letters={agent.letters} agentId={agent.id} state="operator" size={22} decorative />}
      actions={<Button size="small" onClick={onOpen}>Decide</Button>}
    >
      <span className="truncate text-heading">{waiting.kind === 'command' ? `${agent.name} wants to run a command` : waiting.plugin.title}</span>
    </BoxRow>
  );
}

/** Says for a few seconds what became of a command that somebody else answered, or that ran out. */
export function EndedCommand({ ended }: { ended: EndedApproval }) {
  const [shown, setShown] = useState(() => Date.now() - ended.at < UNDO_MS);
  useEffect(() => {
    const timer = setTimeout(() => setShown(false), Math.max(0, ended.at + UNDO_MS - Date.now()));
    return () => clearTimeout(timer);
  }, [ended.at]);
  if (!shown) return null;
  return <BoxRow size={44} role="status" mark={<Lamp state="off" />}>{endWords(ended)}</BoxRow>;
}
