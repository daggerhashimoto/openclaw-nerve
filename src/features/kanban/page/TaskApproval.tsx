import { useRef, useState, type ReactNode } from 'react';
import { TimeLeft } from '@/components/ui/TimeLeft';
import { useGateway } from '@/contexts/GatewayContext';
import { CommandOk, PluginOk } from '@/features/approvals/ApprovalControls';
import type { WaitingApproval } from '@/features/approvals/chatApprovals';
import type { ChatApprovals } from '@/features/approvals/useChatApprovals';
import { useCommandOk } from '@/features/approvals/useCommandOk';
import { usePluginReview, usePluginReviewKey } from '@/features/approvals/usePluginReview';
import type { NativeApproval } from '@/features/attention/nativeApproval';
import { WaitingArrows } from '@/features/questions/QuestionControls';
import { PanelPart } from '@/features/workspace/panel';
import { useLeave } from '@/hooks/useLeave';

interface TaskApprovalProps {
  /** What waits in the chat of the task's run. */
  waits: ChatApprovals;
  /** Its button is the blue one. */
  main: boolean;
  /** It was answered while the focus was in it. */
  onLeave: () => void;
}

/** What the task's agent may only do with your OK. It is answered at once, as in the chat. */
export function TaskApproval({ waits: { approvals, commands, reloadPlugins }, main, onLeave }: TaskApprovalProps) {
  const [picked, setPicked] = useState<string>();
  const at = Math.max(0, approvals.findIndex(({ id }) => id === picked));
  const waiting: WaitingApproval | undefined = approvals[at];
  const command = useCommandOk(waiting?.kind === 'command' ? waiting.command : null, commands);
  const cut = useGateway().connectionState !== 'connected';
  if (!waiting) return null;
  const arrows = <WaitingArrows at={at} count={approvals.length} show={(to) => setPicked(approvals[to]?.id)} what="request" />;
  if (waiting.kind === 'plugin') {
    return <PluginPart plugin={waiting.plugin} main={main} arrows={arrows} reload={reloadPlugins} onLeave={onLeave} />;
  }
  return (
    <OkPart key={waiting.id} until={waiting.command.expiresAt} arrows={arrows} onLeave={onLeave}>
      <CommandOk approval={waiting.command} busy={command?.busy} disabled={cut} error={command?.error} main={main} onDecide={(decision) => void command?.decide(decision)} />
    </OkPart>
  );
}

interface OkPartProps {
  until?: number;
  arrows: ReactNode;
  onLeave: () => void;
  children: ReactNode;
}

/** One request, with its time beside it. The focus stays on the page when it is answered from here. */
function OkPart({ until, arrows, onLeave, children }: OkPartProps) {
  const root = useRef<HTMLDivElement>(null);
  useLeave(root, onLeave);
  return (
    <PanelPart name="Your OK" margin={<div className="task-ok-time"><TimeLeft until={until} />{arrows}</div>}>
      <div ref={root}>{children}</div>
    </PanelPart>
  );
}

interface PluginPartProps extends Omit<OkPartProps, 'until' | 'children'> {
  plugin: NativeApproval;
  main: boolean;
  reload: () => void;
}

function PluginPart(props: PluginPartProps) {
  return <PluginRequest key={usePluginReviewKey(props.plugin)} {...props} />;
}

function PluginRequest({ plugin, main, reload, ...part }: PluginPartProps) {
  const control = usePluginReview(plugin, reload);
  if (!control.visible) return null;
  return (
    <OkPart until={plugin.expires} {...part}>
      <p className="task-asked task-ok-title">{plugin.title}</p>
      <PluginOk plugin={plugin} control={control} main={main} />
    </OkPart>
  );
}
