import { memo, useCallback, useState } from 'react';
import { ChevronDown } from 'lucide-react';
import { AgentKey } from '@/components/ui/AgentKey';
import { Button } from '@/components/ui/button';
import { Menu, MenuChoice, MenuChoices, MenuContent, MenuTrigger } from '@/components/ui/Menu';
import { WordButton } from '@/components/ui/WordButton';
import { SecretField } from '@/features/questions/SecretField';
import { isComposing } from '@/lib/isComposing';
import { canSend, startSend } from '../replies';
import { useInlineReply, useReplyBusy } from '../useInlineReplies';
import type { AskTarget } from '../useAskBox';
import { Dictation } from './Dictation';
import { useDeskEnv } from './deskEnv';
import { ReplyPanel } from './ReplyPanel';
import { useSendField } from './useSendField';

interface AskBoxProps {
  /** The Desk is on screen, so the box may listen. */
  active: boolean;
  target: AskTarget | null;
  targets: readonly AskTarget[];
  onSelectTarget: (sessionKey: string) => void;
  /** The agent the draft was written for is gone. */
  ownerMissing: boolean;
  /** The question the draft was written for is gone, or another one waits now. */
  questionChanged: boolean;
  /** The draft was typed for a private question that does not wait any more: it may only be cleared. */
  privateDraft: boolean;
  /** An answer to the question is on its way. */
  questionBusy: boolean;
  /** Puts text into the open question of a chat; false when none takes it. */
  onRouteQuestion?: (sessionKey: string, text: string) => boolean;
  /** The agent waits for an answer, and the text goes into it. */
  replying: boolean;
  /** The words are private: they are masked, and nobody speaks them. */
  secret: boolean;
  draft: string;
  onDraftChange: (text: string) => void;
  readDraft: () => string;
  /** The agents are still being read. */
  loading: boolean;
  /** Nothing else on the page is blue. */
  main: boolean;
}

/** The box at the foot of the Desk: who, the words, the microphone, Send. The answer shows above it. */
export const AskBox = memo(function AskBox({
  active, target, targets, onSelectTarget, ownerMissing, questionChanged, privateDraft, questionBusy, onRouteQuestion, replying, secret,
  draft: heldDraft, onDraftChange, readDraft, loading, main,
}: AskBoxProps) {
  const { replies: config, person, compact } = useDeskEnv();
  const sessionKey = ownerMissing ? undefined : target?.sessionKey;
  const blocked = ownerMissing || questionChanged || privateDraft || questionBusy;
  const busy = useReplyBusy(config.store, sessionKey);
  const reply = useInlineReply(config.store, sessionKey, 'board');
  const { draft, setDraft, input, submit, onKeyDown } = useSendField((text) => {
    if (blocked) return false;
    if (replying) return Promise.resolve(Boolean(sessionKey && text.trim() && onRouteQuestion?.(sessionKey, text.trim())));
    return startSend(config, sessionKey, busy, text, 'board');
  }, { draft: heldDraft, setDraft: onDraftChange, read: readDraft });
  // An answer to a question goes out even while a message to the same agent is still being answered
  const words = draft.trim() || 'words';
  // Without words Send leads to the field. It is off only when nothing could be sent
  const ready = !blocked && (replying && onRouteQuestion ? Boolean(sessionKey) : canSend(config, sessionKey, busy, words));

  const [voiceError, setVoiceError] = useState<string | null>(null);
  const hear = useCallback((text: string) => {
    const before = readDraft();
    onDraftChange([before.trimEnd(), text].filter(Boolean).join(' '));
    input.current?.focus();
  }, [readDraft, onDraftChange, input]);

  const name = target?.name;
  const label = name ? `${replying ? 'Reply to' : 'Ask'} ${name}` : 'Ask the agent';
  let status: string | null = null;
  if (!target) status = loading ? 'Loading agents' : 'No agent to ask yet';
  else if (!config.connected) status = config.connecting ? 'Connecting' : 'Not connected';
  else if (busy) status = `Waiting for ${name ?? 'the answer'}`;

  const key = target && (
    <>
      <AgentKey size={22} decorative name={name ?? 'Agent'} letters={person(target.agentId)?.letters} agentId={target.agentId} />
      <span className="type-card">{name ?? 'Agent'}</span>
    </>
  );
  return (
    <section aria-label="Ask the agent" className="desk-ask-box">
      {blocked && (
        <p role="status" className="type-small">
          {ownerMissing
            ? `${name ?? 'This agent'} is not there any more. Pick another agent to send this to.`
            : questionBusy && !questionChanged && !privateDraft
              ? 'Your answer is on its way. What you wrote is still here.'
              : 'The question changed. Your draft is still here.'}
          {' '}
          {privateDraft
            ? <WordButton onClick={() => setDraft('')}>Clear the private answer</WordButton>
            : !ownerMissing && questionChanged && sessionKey && (
              <WordButton onClick={() => onSelectTarget(sessionKey)}>{replying ? 'Use it for this question' : 'Use it as a new message'}</WordButton>
            )}
        </p>
      )}
      {reply && <ReplyPanel reply={reply} name={target?.name} agentId={target?.agentId} onDismiss={() => config.store.dismiss(reply.sessionKey)} className="is-over" />}
      {voiceError && <p role="alert" className="type-small text-red-text">{voiceError}</p>}
      {compact && status && <p className="type-small" role="status">{status}</p>}
      <form className="surface-plate desk-ask-plate" data-line="field" onSubmit={(event) => {
        event.preventDefault();
        if (draft.trim()) submit();
        else input.current?.focus();
      }}>
        {targets.length > 1 || (ownerMissing && targets.length > 0) ? (
          <Menu>
            <MenuTrigger>
              <button type="button" data-word="" className="tool desk-ask-who" aria-label={`${label}, change agent`} data-testid="attention-ask-target">
                {key}<ChevronDown aria-hidden="true" className="desk-ask-chevron" />
              </button>
            </MenuTrigger>
            <MenuContent side="top">
              <MenuChoices label="Who gets it" value={ownerMissing ? '' : target?.sessionKey ?? ''} onValueChange={onSelectTarget}>
                {targets.map(({ sessionKey, agentId, name }) => {
                  const recipient = name ?? agentId ?? sessionKey;
                  return (
                    <MenuChoice key={sessionKey} value={sessionKey} textValue={recipient}>
                      <span className="flex items-center gap-[0.6667rem]">
                        <AgentKey size={22} name={recipient} letters={person(agentId)?.letters} agentId={agentId} decorative />
                        <span className="truncate">{recipient}</span>
                      </span>
                    </MenuChoice>
                  );
                })}
              </MenuChoices>
            </MenuContent>
          </Menu>
        ) : key && <span className="desk-ask-who">{key}</span>}
        {secret ? (
          <SecretField
            value={draft}
            onValue={setDraft}
            placeholder={label}
            aria-label={label}
            data-ask-input=""
            className="desk-ask-text"
            onKeyDown={(event) => {
              if (event.key !== 'Enter' || isComposing(event)) return;
              event.preventDefault();
              if (!event.repeat) submit();
            }}
          />
        ) : (
          <textarea
            ref={input}
            rows={1}
            value={draft}
            placeholder={replying || compact ? label : 'What should happen next?'}
            aria-label={label}
            data-ask-input=""
            maxLength={20000}
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={onKeyDown}
            className="desk-ask-text"
          />
        )}
        {!compact && status && <span className="type-small whitespace-nowrap" role="status">{status}</span>}
        {active && target && !secret && <Dictation onText={hear} onError={setVoiceError} agentName={name ?? 'Agent'} room={target.sessionKey} disabled={blocked} />}
        <Button type="submit" size="row" variant={main ? 'main' : 'outline'} disabled={!ready} className="desk-ask-send">Send</Button>
      </form>
    </section>
  );
});
