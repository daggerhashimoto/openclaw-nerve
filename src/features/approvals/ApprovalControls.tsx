import { useCallback, useState, type ReactNode } from 'react';
import { ChevronDown } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Menu, MenuContent, MenuItem, MenuTrigger } from '@/components/ui/Menu';
import { WordButton } from '@/components/ui/WordButton';
import type { ApprovalDecision, ExecApproval } from '@/features/attention/execApprovals';
import { describeScope, type NativeApproval } from '@/features/attention/nativeApproval';
import { placeOf } from './chatApprovals';
import { CommandText } from './CommandText';
import { pluginStands, type PluginControl } from './usePluginReview';

interface CommandOkProps {
  approval: ExecApproval;
  /** Allow once, Always allow and Deny all come here. The caller sends them, at once or after an Undo. */
  onDecide: (decision: ApprovalDecision) => void;
  busy?: boolean;
  /** Nothing can be decided now, such as while the line is down. */
  disabled?: boolean;
  /** Why the last answer did not go through, as a whole sentence. */
  error?: string | null;
  /** Allow once is the one blue button. False where something else is. */
  main?: boolean;
  /** More buttons after them, such as Show the chat. */
  children?: ReactNode;
}

const LOCKED = 'Scroll to the end of the command first';

/** The whole command, what is known of it, and the answers the gateway takes. Give it the approval's id as its key. */
export function CommandOk({ approval, onDecide, busy = false, disabled = false, error, main = true, children }: CommandOkProps) {
  const [seen, setSeen] = useState<string | null>(null);
  const { command, warning, decisions } = approval;
  const onEnd = useCallback(() => setSeen(command), [command]);
  const locked = seen !== command;
  const place = placeOf(approval);
  const variant = main ? 'main' : 'outline';
  return (
    <div className="ok" data-stands={`command ${approval.id}`}>
      <CommandText key={command} onEnd={onEnd}>{command}</CommandText>
      <div className="ok-foot">
        <div className="ok-facts">
          {warning ? <p>{warning}</p> : place && (
            <p>
              Runs {place.cwd && <>in <code>{place.cwd}</code></>}{place.cwd && place.host && ' '}{place.host && <>on {place.host}</>}
            </p>
          )}
          {locked && <p className="type-small">{LOCKED}.</p>}
          {error && <p role="alert" className="type-small text-red-text">{error}</p>}
        </div>
        <div className="ok-buttons">
          {decisions.includes('deny') && <Button disabled={busy || disabled} onClick={() => onDecide('deny')}>Deny</Button>}
          {decisions.includes('allow-once') && (
            <span className="ok-allow">
              <Button variant={variant} busy={busy} disabled={disabled} aria-disabled={locked || undefined} title={locked ? LOCKED : undefined} onClick={() => onDecide('allow-once')}>
                Allow once
              </Button>
              {decisions.includes('allow-always') && (
                <Menu>
                  <MenuTrigger disabled={busy || disabled || locked}>
                    <Button variant={variant} aria-label="More ways to allow it" title={locked ? LOCKED : 'More ways to allow it'} className="ok-more"><ChevronDown aria-hidden="true" /></Button>
                  </MenuTrigger>
                  <MenuContent align="end" side="top"><MenuItem onSelect={() => onDecide('allow-always')}>Always allow</MenuItem></MenuContent>
                </Menu>
              )}
            </span>
          )}
          {children}
        </div>
      </div>
    </div>
  );
}

interface PluginOkProps {
  plugin: NativeApproval;
  control: PluginControl;
  main?: boolean;
}

/** What a plugin asks: all it says, then Review, and only then Allow once. */
export function PluginOk({ plugin, control, main = true }: PluginOkProps) {
  const { canReview, review, busy, changed, sent, link, look, decide } = control;
  const [seen, setSeen] = useState(false);
  const onEnd = useCallback(() => setSeen(true), []);
  const facts = [plugin.pluginId ?? 'Unknown plugin', plugin.severity, plugin.toolName].filter(Boolean).join(' · ');
  const variant = main ? 'main' : 'outline';
  return (
    <div className="ok" data-stands={pluginStands(plugin, control)}>
      <p className="type-small ok-said">{facts}</p>
      <p className="ok-said">{plugin.description}</p>
      {plugin.scope && <p className="ok-said">{describeScope(plugin.scope)}</p>}
      {plugin.detail && <p className="ok-said">{plugin.detail}</p>}
      {review?.evidence && <CommandText onEnd={onEnd}>{review.evidence}</CommandText>}
      <div className="ok-foot">
        <div className="ok-facts">
          {changed && <p role="alert" className="type-small text-red-text">Review unavailable or changed. Check the current request in OpenClaw.</p>}
          {sent && <p role="status" className="type-small">Decision sent. Checking pending requests.</p>}
          {!sent && (!canReview || changed) && !link && <p className="type-small">It can only be answered in OpenClaw’s own Control UI.</p>}
        </div>
        {!sent && (
          <div className="ok-buttons">
            {!canReview || changed
              ? link && <WordButton asChild tone="info"><a href={link} target="_blank" rel="noopener noreferrer">Review in OpenClaw Control UI</a></WordButton>
              : !review
                ? <Button variant={variant} busy={busy} onClick={look}>Review</Button>
                : (
                  <>
                    {review.deny && <Button disabled={busy} onClick={() => decide('deny')}>Deny</Button>}
                    {review.allowOnce && (
                      <Button variant={variant} busy={busy} aria-disabled={!seen || undefined} title={seen ? undefined : 'Scroll to the end first'} onClick={() => decide('allow-once')}>
                        Allow once
                      </Button>
                    )}
                  </>
                )}
          </div>
        )}
      </div>
    </div>
  );
}
