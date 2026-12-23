import type { ReactNode, Ref } from 'react';
import { Button } from '@/components/ui/button';
import { RuleNode } from '@/components/ui/Diamond';
import { InputBar, type InputBarHandle } from './InputBar';
import { InputQueue } from './InterventionControls';
import { LiveHorizon } from './LiveHorizon';
import { RunTime } from './components/RunClock';
import type { ComposerQuestion, ImageAttachment, OutgoingUploadPayload, SendResult } from './types';
import type { Intervention } from './useIntervention';

export interface MessageBoxProps {
  ref?: Ref<InputBarHandle>;
  agentName: string;
  onSend: (text: string, attachments?: ImageAttachment[], uploadPayload?: OutgoingUploadPayload) => void | SendResult | Promise<void | SendResult>;
  /** Stops the reply on screen. */
  onAbort: () => void;
  isGenerating: boolean;
  intervention?: Intervention;
  /** The agent's pending questions, and what the field needs to know of the one that is open. */
  questionDock?: ReactNode;
  question?: ComposerQuestion;
  onWakeWordState?: (enabled: boolean, toggle: () => void) => void;
  showCommandPaletteButton?: boolean;
  onOpenCommandPalette?: () => void;
  /** False while another view hides the chat. */
  backEnabled?: boolean;
  performanceMode?: boolean;
}

/** The whole foot of a chat: what the agent needs, what waits, and the field to write in. */
export function MessageBox({
  ref, agentName, onSend, onAbort, isGenerating, intervention, questionDock, question, onWakeWordState,
  showCommandPaletteButton, onOpenCommandPalette, backEnabled, performanceMode,
}: MessageBoxProps) {
  return (
    <div className="chat-foot">
      <RuleNode className="left-0 top-0" />
      <LiveHorizon active={isGenerating} performanceMode={performanceMode} />
      {intervention && <InputQueue value={intervention} />}
      {questionDock}
      {isGenerating && intervention?.canStop && (
        <div className="chat-stop">
          <span className="type-mono text-live-text"><RunTime /></span>
          <Button size="small" aria-label="Stop this reply" title="Stops this reply. Background processes are separate." onClick={onAbort}>Stop</Button>
        </div>
      )}
      <InputBar
        ref={ref}
        onSend={onSend}
        question={question}
        isGenerating={isGenerating}
        onWakeWordState={onWakeWordState}
        agentName={agentName}
        showCommandPaletteButton={showCommandPaletteButton}
        onOpenCommandPalette={onOpenCommandPalette}
        backEnabled={backEnabled}
      />
    </div>
  );
}
