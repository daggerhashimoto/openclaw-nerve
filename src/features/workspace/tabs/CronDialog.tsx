/**
 * CronDialog: modal for creating or editing cron jobs.
 */

import { useState, useCallback, useRef, useEffect, type SelectHTMLAttributes } from 'react';
import { ChevronDown, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { useBackHandler } from '@/hooks/useBackHandler';
import type { CronJob, CronSave } from '../hooks/useCrons';
import { cronChanges, cronFormOf, rebaseCronForm, type CronForm, type DeliveryMode, type PayloadKind, type ScheduleKind } from '../cronForm';
import { useSessionContext } from '@/contexts/SessionContext';
import { getSessionKey } from '@/types';
import { modelOptionLabels, modelRefDisplay, modelRefSource, type ModelLabelSource } from '@/lib/modelLabels';
import { fetchGatewayRoute } from '@/lib/gatewayMethods';

interface CronDialogProps {
  open: boolean;
  onClose: () => void;
  /** A new job, or what an edit changes about one that had `revision` when it was opened. */
  onSubmit: (changes: Record<string, unknown>, revision?: string) => Promise<CronSave>;
  mode: 'create' | 'edit';
  /** Pre-fill form when editing */
  initialData?: CronJob | null;
}

type ModelInfo = Omit<ModelLabelSource, 'label'> & { label?: string };

const INTERVAL_PRESETS = [
  { value: '300000', label: '5 minutes' },
  { value: '900000', label: '15 minutes' },
  { value: '1800000', label: '30 minutes' },
  { value: '3600000', label: '1 hour' },
  { value: '7200000', label: '2 hours' },
  { value: '21600000', label: '6 hours' },
  { value: '43200000', label: '12 hours' },
  { value: '86400000', label: '24 hours' },
];

const CHANNEL_LABELS: Record<string, string> = {
  last: 'Last used channel',
  whatsapp: 'WhatsApp',
  telegram: 'Telegram',
  discord: 'Discord',
  signal: 'Signal',
  slack: 'Slack',
  irc: 'IRC',
  googlechat: 'Google Chat',
  imessage: 'iMessage',
};

const CHANNEL_PLACEHOLDERS: Record<string, string> = {
  whatsapp: '+905551234567',
  telegram: '-100123456789 or @username',
  discord: 'channel-id',
  signal: '+905551234567',
  slack: '#channel or @user',
  irc: '#channel',
  googlechat: 'space-id',
  imessage: '+905551234567',
};

function agentIdFromSessionKey(sessionKey: string | undefined): string | undefined {
  return sessionKey?.match(/^agent:([^:]+):/)?.[1];
}

/** When a job runs that Nerve has no fields for. */
const OTHER_SCHEDULES: Partial<Record<CronJob['scheduleKind'], string>> = {
  'on-exit': 'It runs when a command has ended.',
  stream: 'It runs when a watched command reports something.',
  event: 'It runs when an event arrives.',
};

/** Where an agent task runs that is not a private run, by its session target. */
const CONTEXT_NOTES: Record<string, string> = {
  current: 'This task runs with the context of the chat it was made in.',
  main: "This task runs in the agent's main session and shares its context.",
};

/** What to say when the operator and somebody else both changed the same part of a job. */
function clashNotice(parts: string[]): string {
  const [verb, pronoun] = parts.length === 1 ? ['was', 'it'] : ['were', 'them'];
  return `The ${parts.join(' and the ')} ${verb} changed somewhere else while this was open. Save again to replace ${pronoun} with yours, or cancel to keep ${pronoun}.`;
}

/** What to say when somebody else took away the part of a job that the operator changed. */
function goneNotice(parts: string[]): string {
  const many = parts.length > 1;
  return `Somewhere else this job was made into one without the ${parts.join(' and the ')} you changed, so ${many ? 'those changes are' : 'that change is'} not saved. This is the job as it is now.`;
}

function deliverySummary({ deliveryMode, channel, to }: CronForm): string {
  if (deliveryMode === 'webhook') return 'Send to a web address';
  if (deliveryMode === 'none') return 'Keep the result inside Nerve';
  const via = !channel ? 'the default channel' : channel === 'last' ? 'the last used channel' : CHANNEL_LABELS[channel] ?? channel;
  return `Send to ${to.trim() || 'the default recipient'} via ${via}`;
}

function formatCustomInterval(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return 'Custom interval';
  if (ms % 86_400_000 === 0) {
    const days = ms / 86_400_000;
    return `${days} ${days === 1 ? 'day' : 'days'} (custom)`;
  }
  if (ms % 3_600_000 === 0) {
    const hours = ms / 3_600_000;
    return `${hours} ${hours === 1 ? 'hour' : 'hours'} (custom)`;
  }
  if (ms % 60_000 === 0) {
    const minutes = ms / 60_000;
    return `${minutes} ${minutes === 1 ? 'minute' : 'minutes'} (custom)`;
  }
  if (ms % 1_000 === 0) {
    const seconds = ms / 1_000;
    return `${seconds} ${seconds === 1 ? 'second' : 'seconds'} (custom)`;
  }
  return `${ms} ms (custom)`;
}

function SectionShell({
  title,
  description,
  children,
  className = '',
}: {
  title: string;
  description: string;
  children: React.ReactNode;
  className?: string;
}) {
  // A flat section: heading, one line of copy, then the fields. Sections stack with hairlines, never boxes.
  return (
    <section className={`cron-section border-t border-border pt-3 first:border-t-0 first:pt-0 ${className}`}>
      <div className="space-y-0.5">
        <h3 className="settings-heading">{title}</h3>
        <p className="text-[0.8rem] leading-relaxed text-muted-foreground">{description}</p>
      </div>
      <div className="mt-3 space-y-3">{children}</div>
    </section>
  );
}

function CronSelect(props: SelectHTMLAttributes<HTMLSelectElement>) {
  const { className = '', children, ...rest } = props;

  return (
    <div className="relative">
      <select
        {...rest}
        className={`cockpit-select appearance-none pr-9 max-sm:h-11 ${className}`.trim()}
      >
        {children}
      </select>
      <ChevronDown
        size={14}
        aria-hidden="true"
        className="pointer-events-none absolute right-2.5 top-1/2 -translate-y-1/2 text-muted-foreground"
      />
    </div>
  );
}

/** Modal dialog for creating or editing a cron job (schedule, prompt, model, channel). */
export function CronDialog(props: CronDialogProps) {
  // Closing ends this form's lifetime, even when reopening the same job.
  return props.open ? <CronDialogForm {...props} /> : null;
}

function CronDialogForm({ open, onClose, onSubmit, mode, initialData }: CronDialogProps) {
  // The job as it was opened, which an edit is compared with. Null for a new one.
  const [job, setJob] = useState(() => (mode === 'edit' && initialData ? initialData : null));
  const [form, setForm] = useState(() => cronFormOf(job));
  const edit = (change: Partial<CronForm>) => setForm(current => ({ ...current, ...change }));
  const saved = cronFormOf(job);
  const savedModel = saved.model;
  const { agentName, sessions, defaultSessionKey } = useSessionContext();

  // A new job goes to the gateway's default chat. When the roster is unavailable, leave the choice to
  // cron.add rather than pinning a guess. A job that exists stays where it is.
  const targetSessionKey = job ? job.sessionKey : defaultSessionKey ?? undefined;
  const jobAgentId = job?.agentId ?? agentIdFromSessionKey(targetSessionKey ?? defaultSessionKey ?? undefined);
  const jobAgentName = !jobAgentId || jobAgentId === 'main'
    ? agentName
    : sessions.find(session => getSessionKey(session) === `agent:${jobAgentId}:main`)?.identityName || jobAgentId;

  const [models, setModels] = useState<{ value: string; label: string }[]>([]);
  const [availableChannels, setAvailableChannels] = useState<string[]>([]);
  // The job's own channel stays listed even when this host's config does not name it.
  const channelOptions = saved.channel && !availableChannels.includes(saved.channel)
    ? [...availableChannels, saved.channel]
    : availableChannels;
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');
  const dialogRef = useRef<HTMLDialogElement>(null);

  // Fetch available models and configured channels when dialog opens
  useEffect(() => {
    if (!open) return;
    const fallbackModels = [
      { value: '', label: 'Default model' },
      ...(savedModel ? [{ value: savedModel, label: modelRefDisplay(savedModel).full }] : []),
    ];
    fetchGatewayRoute('/api/gateway/models')
      .then(r => (r.ok ? r.json().catch(() => null) : null))
      .then((data: { models?: ModelInfo[] } | null) => {
        if (Array.isArray(data?.models)) {
          // Every option reads `<Harness> - <Model>`, the same text as the chat header's list.
          const catalog = data.models.map((m): ModelLabelSource => ({
            ...m,
            label: m.label || m.id.split('/').pop() || m.id,
          }));
          // The job's saved model, when the catalog does not list it, is labelled with the rest so
          // it cannot read like a different catalog row.
          if (savedModel && !catalog.some(m => m.id === savedModel)) {
            catalog.push(modelRefSource(savedModel));
          }
          const labels = modelOptionLabels(catalog, ['Default model']);
          setModels([
            { value: '', label: 'Default model' },
            ...catalog.map(m => ({ value: m.id, label: labels.get(m.id) ?? m.label })),
          ]);
        } else {
          setModels(fallbackModels);
        }
      })
      .catch(() => {
        setModels(fallbackModels);
      });
    fetch('/api/channels')
      .then(r => (r.ok ? r.json().catch(() => null) : null))
      .then((data: { channels?: string[] } | null) => {
        const ch = data?.channels || [];
        setAvailableChannels(ch);
      })
      .catch(() => setAvailableChannels([]));
  }, [open, savedModel]);

  useEffect(() => {
    if (open) {
      dialogRef.current?.showModal();
    } else {
      dialogRef.current?.close();
    }
  }, [open]);

  const handleClose = useCallback(() => {
    setError('');
    onClose();
  }, [onClose]);
  // Android hardware back closes the cron dialog; Escape/backdrop already do.
  useBackHandler(open, handleClose);

  const handleDialogClick = useCallback((e: React.MouseEvent<HTMLDialogElement>) => {
    if (e.target === dialogRef.current) handleClose();
  }, [handleClose]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submitting) return;
    setError('');
    const stop = (reason: string) => {
      setSubmitting(false);
      setError(reason);
    };

    let opened = job;
    let fields = form;
    for (let attempt = 0; ; attempt += 1) {
      const built = cronChanges(opened, fields);
      if ('error' in built) return stop(built.error);
      const { changes } = built;
      if (opened && Object.keys(changes).length === 0) return handleClose();

      setSubmitting(true);
      const result: CronSave = await onSubmit(
        opened ? changes : { ...changes, enabled: true, ...(targetSessionKey ? { sessionKey: targetSessionKey } : {}) },
        opened?.configRevision,
      ).catch((err: unknown) => ({ ok: false, error: err instanceof Error ? err.message : '' }));
      // The operator may have closed this instance and opened another during the request.
      if (!dialogRef.current) return;
      if (result.ok) return handleClose();
      if (!opened || !result.latest) return stop(result.error || `Failed to ${opened ? 'update' : 'create'} cron job`);

      // Somebody changed the job meanwhile. What the operator changed goes on top of it, unless both changed the same part.
      const rebased = rebaseCronForm(opened, result.latest, fields);
      opened = result.latest;
      fields = rebased.form;
      setJob(opened);
      setForm(fields);
      if (rebased.gone.length > 0) return stop([goneNotice(rebased.gone), ...(rebased.clashes.length > 0 ? [clashNotice(rebased.clashes)] : [])].join(' '));
      if (rebased.clashes.length > 0) return stop(clashNotice(rebased.clashes));
      if (attempt > 0) return stop('This job keeps changing. Try again in a moment.');
    }
  };

  if (!open) return null;

  const isEdit = mode === 'edit';
  // A job that runs in a chat, or in a conversation of its own, goes on doing so while it stays an agent task.
  const keepsContext = saved.payloadKind === 'agentTurn' && (job?.sessionTarget ?? 'isolated') !== 'isolated';
  // The dialog's box is inset by the safe areas on every side (plus a small margin), and
  // m-auto centers the fit-content dialog inside it, so a full-height form never runs
  // under the status bar or gesture bar. max-h is that box's height, at every breakpoint.
  return (
    <dialog
      ref={dialogRef}
      onCancel={handleClose}
      onClick={handleDialogClick}
      aria-labelledby="cron-dialog-title"
      className="fixed top-[calc(env(safe-area-inset-top,0px)+0.533rem)] right-[env(safe-area-inset-right,0px)] bottom-[calc(env(safe-area-inset-bottom,0px)+0.533rem)] left-[env(safe-area-inset-left,0px)] z-50 m-auto max-h-[calc(100dvh-1.067rem-env(safe-area-inset-top,0px)-env(safe-area-inset-bottom,0px))] w-[min(1040px,calc(100vw-1.067rem-env(safe-area-inset-left,0px)-env(safe-area-inset-right,0px)))] overflow-y-auto rounded-md border border-border bg-popover p-0 text-foreground nerve-menu-shadow backdrop:bg-background/80 sm:top-[calc(env(safe-area-inset-top,0px)+1rem)] sm:bottom-[calc(env(safe-area-inset-bottom,0px)+1rem)] sm:max-h-[calc(100dvh-2rem-env(safe-area-inset-top,0px)-env(safe-area-inset-bottom,0px))]"
      style={{ overscrollBehavior: 'contain' }}
    >
      <form onSubmit={handleSubmit} onClick={e => e.stopPropagation()} className="flex flex-col">
        {/* Header */}
        <div className="border-b border-border py-1.5 pl-4 pr-1.5 sm:pl-5">
          <div className="flex items-center justify-between gap-3">
            <h2 id="cron-dialog-title" className="text-[1.067rem] font-semibold text-foreground">
              {isEdit ? 'Edit cron job' : 'Create cron job'}
            </h2>
            <button
              type="button"
              onClick={handleClose}
              className="shell-icon-button"
              aria-label="Close"
            >
              <X size={14} />
            </button>
          </div>
        </div>

        <div className="grid gap-3 px-3 py-3 sm:gap-4 sm:px-4 sm:py-4 lg:grid-cols-[minmax(0,0.88fr)_minmax(0,1.12fr)]">
          <div className="space-y-4">
            <SectionShell
              title="Name and timing"
              description="Name the job and choose the cadence it should follow."
            >
              <div className="grid gap-3 sm:grid-cols-2">
                <div className="flex flex-col gap-1">
                  <label htmlFor="cron-name" className="cockpit-field-label">Name (optional)</label>
                  <input
                    id="cron-name"
                    type="text"
                    value={form.name}
                    onChange={e => edit({ name: e.target.value })}
                    placeholder="Morning status digest"
                    className="cockpit-input"
                  />
                </div>

                {form.scheduleKind && (
                  <div className="flex flex-col gap-1">
                    <span className="cockpit-field-label">Schedule type</span>
                    <CronSelect
                      value={form.scheduleKind}
                      onChange={e => edit({ scheduleKind: e.target.value as ScheduleKind })}
                      aria-label="Schedule type"
                    >
                      <option value="every">Recurring interval</option>
                      <option value="cron">Cron expression</option>
                      <option value="at">One-shot at time</option>
                    </CronSelect>
                  </div>
                )}
              </div>

              {job && !form.scheduleKind && (
                <div className="cockpit-note">
                  {OTHER_SCHEDULES[job.scheduleKind] ?? 'It runs on a schedule of its own.'} Nerve cannot change that and leaves it as it is.
                </div>
              )}

              {form.scheduleKind === 'cron' && (
                <div className="grid gap-3 sm:grid-cols-2">
                  <div className="flex flex-col gap-1">
                    <label htmlFor="cron-expr" className="cockpit-field-label">Cron expression</label>
                    <input
                      id="cron-expr"
                      type="text"
                      value={form.expr}
                      onChange={e => edit({ expr: e.target.value })}
                      placeholder="0 9 * * *"
                      className="cockpit-input cockpit-input-mono"
                    />
                    <span className="cockpit-field-hint">Minute, hour, day, month, weekday.</span>
                  </div>
                  <div className="flex flex-col gap-1">
                    <label htmlFor="cron-tz" className="cockpit-field-label">Timezone (optional)</label>
                    <input
                      id="cron-tz"
                      type="text"
                      value={form.tz}
                      onChange={e => edit({ tz: e.target.value })}
                      placeholder="Europe/Berlin"
                      className="cockpit-input cockpit-input-mono"
                    />
                    <span className="cockpit-field-hint">Blank uses the server timezone.</span>
                  </div>
                </div>
              )}

              {form.scheduleKind === 'every' && (
                <div className="flex flex-col gap-1">
                  <span className="cockpit-field-label">Interval</span>
                  <CronSelect
                    value={form.everyMs}
                    onChange={e => edit({ everyMs: e.target.value })}
                    aria-label="Interval"
                  >
                    {!INTERVAL_PRESETS.some((option) => option.value === form.everyMs) && form.everyMs && (
                      <option value={form.everyMs}>{formatCustomInterval(Number(form.everyMs))}</option>
                    )}
                    {INTERVAL_PRESETS.map((option) => (
                      <option key={option.value} value={option.value}>{option.label}</option>
                    ))}
                  </CronSelect>
                  <span className="cockpit-field-hint">Best for recurring checks and summaries.</span>
                </div>
              )}

              {form.scheduleKind === 'at' && (
                <div className="flex flex-col gap-1">
                  <label htmlFor="cron-at-time" className="cockpit-field-label">Date &amp; time</label>
                  <input
                    id="cron-at-time"
                    type="datetime-local"
                    value={form.at}
                    onChange={e => edit({ at: e.target.value })}
                    className="cockpit-input cockpit-input-mono [&::-webkit-calendar-picker-indicator]:opacity-70 [&::-webkit-calendar-picker-indicator]:hover:opacity-100"
                  />
                  <span className="cockpit-field-hint">Use this for a single future run.</span>
                </div>
              )}
            </SectionShell>

            {form.payloadKind ? (
              <SectionShell
                title="How it runs"
                description={`Cron jobs currently run under ${jobAgentName}'s main agent. Choose whether the work happens in a private cron session or posts into the main thread.`}
              >
                <div className="flex flex-col gap-1">
                  <span className="cockpit-field-label">Execution type</span>
                  <CronSelect
                    value={form.payloadKind}
                    onChange={e => edit({ payloadKind: e.target.value as PayloadKind })}
                    aria-label="Payload type"
                  >
                    <option value="agentTurn">{keepsContext ? 'Agent task (keeps its context)' : 'Agent task (private run)'}</option>
                    <option value="systemEvent">System event (post into root)</option>
                  </CronSelect>
                </div>
                <div className="cockpit-note">
                  {form.payloadKind === 'systemEvent'
                    ? `System events post directly into ${jobAgentName}'s main thread and suit reminders or lightweight alerts.`
                    : keepsContext
                      ? `${CONTEXT_NOTES[job?.sessionTarget ?? ''] ?? 'This task runs in a conversation of its own and remembers earlier runs.'} That stays as it is.`
                      : `Agent tasks run in their own private cron session beneath ${jobAgentName}'s main agent and keep the main thread clean.`}
                </div>
              </SectionShell>
            ) : job && (
              <SectionShell title="What it runs" description={`This job runs a ${job.payloadKind}, without an agent.`}>
                {job.command && (
                  <pre className="max-h-40 overflow-auto whitespace-pre-wrap break-words rounded-[3px] border border-border bg-background px-3 py-2 font-mono text-[0.8rem] text-foreground">{job.command}</pre>
                )}
                <div className="cockpit-note">Nerve cannot change that and leaves it as it is.</div>
              </SectionShell>
            )}
          </div>

          <div className="space-y-4">
            {form.payloadKind && <SectionShell
              title={form.payloadKind === 'agentTurn' ? 'What the agent should do' : 'What the event should say'}
              description={form.payloadKind === 'agentTurn'
                ? 'Write the task the same way you would brief a teammate.'
                : 'Write the message that should appear when the schedule fires.'}
            >
              <div className="flex flex-col gap-1">
                <label htmlFor="cron-message" className="cockpit-field-label">
                  {form.payloadKind === 'agentTurn' ? 'Prompt' : 'Event text'}
                </label>
                {/* The brief is the operator's words: an operator window that warms while you type */}
                <div className="nerve-window-frame">
                  <div className="nerve-window rounded-[3px]">
                    <textarea
                      id="cron-message"
                      value={form.message}
                      onChange={e => edit({ message: e.target.value })}
                      rows={3}
                      placeholder={form.payloadKind === 'agentTurn' ? 'Check my inbox, summarize the important items, and flag anything that needs a reply.' : 'Reminder: standup in 10 minutes.'}
                      className="block min-h-[118px] w-full resize-y border-0 bg-transparent px-3 py-2 text-[0.867rem] leading-relaxed text-foreground outline-none placeholder:text-muted-foreground"
                    />
                  </div>
                </div>
              </div>

              {form.payloadKind === 'agentTurn' && models.length > 0 && (
                <div className="flex flex-col gap-1">
                  <span className="cockpit-field-label">Model</span>
                  <CronSelect
                    value={form.model}
                    onChange={e => edit({ model: e.target.value })}
                    aria-label="Model"
                  >
                    {models.map((option) => (
                      <option key={option.value || 'default-model'} value={option.value}>{option.label}</option>
                    ))}
                  </CronSelect>
                  <span className="cockpit-field-hint">Leave this on default unless the job needs a specific model.</span>
                </div>
              )}
            </SectionShell>}

            {form.payloadKind !== 'systemEvent' && (
              <SectionShell
                title="What happens after it finishes"
                description="Choose whether the result stays in Nerve or gets sent out."
              >
                <div className="flex flex-col gap-1">
                  <span className="cockpit-field-label">Result handling</span>
                  <CronSelect
                    value={form.deliveryMode}
                    onChange={e => edit({ deliveryMode: e.target.value as DeliveryMode })}
                    aria-label="Delivery mode"
                  >
                    {saved.deliveryMode === 'webhook' && <option value="webhook">Send result to a web address</option>}
                    <option value="announce">Send result to a channel</option>
                    <option value="none">Keep it inside Nerve</option>
                  </CronSelect>
                </div>

                {form.deliveryMode === 'none' && (
                  <div className="cockpit-note">
                    {form.payloadKind ? 'The result stays in the session transcript for later review.' : 'The result stays in the run history.'}
                  </div>
                )}

                {form.deliveryMode === 'webhook' && (
                  <div className="cockpit-note">
                    The result goes to the web address set for this job. Nerve cannot change the address and leaves it as it is.
                  </div>
                )}

                {form.deliveryMode === 'announce' && (
                  <div className="space-y-2.5">
                    {channelOptions.length === 0 ? (
                      <div className="cockpit-note">
                        No messaging channels are configured yet. Set one up in OpenClaw first, or keep the job inside Nerve.
                      </div>
                    ) : (
                      <div className="grid gap-3 sm:grid-cols-2">
                        <div className="flex flex-col gap-1">
                          <span className="cockpit-field-label">Channel</span>
                          <CronSelect
                            value={form.channel}
                            onChange={e => edit({ channel: e.target.value })}
                            aria-label="Delivery channel"
                          >
                            <option value="">Select channel…</option>
                            {channelOptions.map((channel) => (
                              <option key={channel} value={channel}>{CHANNEL_LABELS[channel] || channel}</option>
                            ))}
                          </CronSelect>
                        </div>
                        <div className="flex flex-col gap-1">
                          <label htmlFor="cron-deliver-to" className="cockpit-field-label">Recipient / destination</label>
                          <input
                            id="cron-deliver-to"
                            type="text"
                            value={form.to}
                            onChange={e => edit({ to: e.target.value })}
                            placeholder={CHANNEL_PLACEHOLDERS[form.channel] || 'recipient ID'}
                            className="cockpit-input cockpit-input-mono"
                          />
                        </div>
                      </div>
                    )}
                    <div className="cockpit-note">
                      OpenClaw sends the result when the run has finished.
                    </div>
                  </div>
                )}
              </SectionShell>
            )}

            {error && (
              <div className="cockpit-note" data-tone="danger">{error}</div>
            )}

            <div className="flex flex-col items-stretch gap-3 border-t border-border pt-3 sm:flex-row sm:items-center sm:justify-between sm:gap-4">
              <p className="min-w-0 break-words text-[0.8rem] leading-relaxed text-muted-foreground" aria-live="polite">
                {deliverySummary(form)}
              </p>
              <div className="flex items-center justify-end gap-2">
                <Button type="button" variant="outline" size="row" onClick={handleClose} disabled={submitting}>
                  Cancel
                </Button>
                <Button variant="main" type="submit" size="row" disabled={submitting} className="sm:shrink-0">
                  {submitting ? (isEdit ? 'Saving' : 'Creating') : (isEdit ? 'Save changes' : 'Create cron')}
                </Button>
              </div>
            </div>
          </div>
        </div>
      </form>
    </dialog>
  );
}
