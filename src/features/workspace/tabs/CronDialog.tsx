/**
 * CronDialog: modal for creating or editing cron jobs.
 */

import { useState, useCallback, useRef, useEffect, type SelectHTMLAttributes } from 'react';
import { ChevronDown, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { useBackHandler } from '@/hooks/useBackHandler';
import type { CronJob } from '../hooks/useCrons';
import { useSessionContext } from '@/contexts/SessionContext';
import { getSessionKey } from '@/types';
import { modelOptionLabels, modelRefDisplay, modelRefSource, type ModelLabelSource } from '@/lib/modelLabels';
import { carryModelPin, splitModelPin } from '@/lib/modelRef';
import { fetchGatewayRoute } from '@/lib/gatewayMethods';

interface CronDialogProps {
  open: boolean;
  onClose: () => void;
  onSubmit: (job: Record<string, unknown>) => Promise<boolean>;
  mode: 'create' | 'edit';
  /** Pre-fill form when editing */
  initialData?: CronJob | null;
}

type ScheduleKind = 'cron' | 'every' | 'at';
type PayloadKind = 'agentTurn' | 'systemEvent';
type DeliveryMode = 'none' | 'announce';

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

/**
 * Split the send line Nerve appends to a prompt (see handleSubmit) back into the prompt,
 * channel and recipient, so an edit shows the delivery and Save rebuilds the same line.
 * The exact line handleSubmit writes is matched first, so a target may hold parentheses;
 * older wordings fall back to a looser match. A line without a readable channel and target
 * stays in the prompt, so Save keeps it as is.
 */
function splitDeliveryInstruction(msg: string): { message: string; channel?: string; to?: string } {
  const match = msg.match(/\n\nSend the result using the message tool \(channel=([^,)]+), target=(.+)\)\. Keep the message concise\. After sending, respond with only: NO_REPLY\s*$/)
    ?? msg.match(/\n\n(?:After completing the task, s|S)end the result using the message tool \(channel=([^,)]+), target=([^)]+)\).*$/s);
  if (!match) return { message: msg };
  return { message: msg.slice(0, match.index), channel: match[1].trim(), to: match[2].trim() };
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

function isoToLocal(iso: string): string {
  try {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '';
    // datetime-local expects YYYY-MM-DDTHH:MM
    const pad = (n: number) => n.toString().padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
  } catch {
    return '';
  }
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
  return props.open ? <CronForm {...props} /> : null;
}

function CronForm({ open, onClose, onSubmit, mode, initialData }: CronDialogProps) {
  const prefill = mode === 'edit' && initialData ? initialData : null;
  // The catalog strips `@provider:profile` pins, so the select holds the bare model and the
  // job's saved pin is carried back onto whatever same-provider model the operator picks.
  const savedModelRef = prefill?.model ?? '';
  const savedModel = splitModelPin(savedModelRef);
  const jobId = prefill?.id ?? '';
  const { agentName, sessions, defaultSessionKey } = useSessionContext();

  // Where the job runs. Saving must not move it: an edit sends back the job's own
  // sessionKey and agentId (or neither, when it has none), and keeps its enabled state.
  // When the roster is unavailable, leave the choice to cron.add rather than pinning a guess.
  const targetSessionKey = prefill ? prefill.sessionKey : defaultSessionKey ?? undefined;
  const targetAgentId = prefill ? prefill.agentId : undefined;
  const jobEnabled = prefill ? prefill.enabled : true;
  const jobAgentId = targetAgentId ?? agentIdFromSessionKey(targetSessionKey ?? defaultSessionKey ?? undefined);
  const jobAgentName = !jobAgentId || jobAgentId === 'main'
    ? agentName
    : sessions.find(session => getSessionKey(session) === `agent:${jobAgentId}:main`)?.identityName || jobAgentId;

  const [name, setName] = useState(() => prefill?.name || '');
  const [scheduleKind, setScheduleKind] = useState<ScheduleKind>(() => prefill?.scheduleKind || 'every');
  const [cronExpr, setCronExpr] = useState(() => prefill?.schedule || '0 9 * * *');
  const [cronTz, setCronTz] = useState(() => prefill?.scheduleTz || '');
  const [everyMs, setEveryMs] = useState(() => prefill?.everyMs?.toString() || '3600000');
  const [atTime, setAtTime] = useState(() => {
    const original = prefill?.scheduleKind === 'at' ? prefill.at : undefined;
    const initial = original ? isoToLocal(original) : '';
    return { original, initial, value: initial };
  });
  // A job Nerve set up to send its result carries the send line in its prompt and delivery
  // mode none; read the channel and recipient back from that line.
  const prefillSplit = splitDeliveryInstruction(prefill?.message || '');
  const prefillSends = Boolean(prefillSplit.channel) || prefill?.delivery?.mode === 'announce';
  const prefillChannel = prefillSplit.channel ?? prefill?.delivery?.channel ?? '';
  const [payloadKind, setPayloadKind] = useState<PayloadKind>(() => prefill?.payloadKind || 'agentTurn');
  const [message, setMessage] = useState(() => prefillSplit.message);
  const [model, setModel] = useState(() => savedModel.model);
  const [deliveryMode, setDeliveryMode] = useState<DeliveryMode>(() => prefillSends ? 'announce' : 'none');
  const [deliveryChannel, setDeliveryChannel] = useState(() => prefillChannel);
  const [deliveryTo, setDeliveryTo] = useState(() => prefillSplit.to ?? prefill?.delivery?.to ?? '');
  const [models, setModels] = useState<{ value: string; label: string }[]>([]);
  const [availableChannels, setAvailableChannels] = useState<string[]>([]);
  // The job's own channel stays listed even when this host's config does not name it.
  const channelOptions = prefillChannel && !availableChannels.includes(prefillChannel)
    ? [...availableChannels, prefillChannel]
    : availableChannels;
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');
  const dialogRef = useRef<HTMLDialogElement>(null);

  // Fetch available models and configured channels when dialog opens
  useEffect(() => {
    if (!open) return;
    const fallbackModels = [
      { value: '', label: 'Default model' },
      ...(savedModel.model ? [{ value: savedModel.model, label: modelRefDisplay(savedModel.model).full }] : []),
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
          // The job's saved bare model, when the catalog does not list it, is labelled with the rest so
          // it cannot read like a different catalog row, and keeps the pin saved above.
          if (savedModel.model && !catalog.some(m => m.id === savedModel.model)) {
            catalog.push(modelRefSource(savedModel.model));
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
  }, [open, savedModel.model]);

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

  const handleSubmit = useCallback(async (e: React.FormEvent) => {
    e.preventDefault();
    if (submitting) return;
    setError('');

    if (!message.trim()) {
      setError('Message/prompt is required');
      return;
    }

    const preservesExistingImplicitChannel =
      mode === 'edit' && prefill?.delivery?.mode === 'announce' && !prefillChannel;
    if (
      payloadKind === 'agentTurn' &&
      deliveryMode === 'announce' &&
      !deliveryChannel &&
      !preservesExistingImplicitChannel
    ) {
      setError('Select a delivery channel or switch to "Keep it inside Nerve"');
      return;
    }

    // Build schedule
    let schedule: Record<string, unknown>;
    if (scheduleKind === 'cron') {
      if (!cronExpr.trim()) { setError('Cron expression required'); return; }
      schedule = { kind: 'cron', expr: cronExpr.trim() };
      if (cronTz.trim()) schedule.tz = cronTz.trim();
    } else if (scheduleKind === 'every') {
      schedule = { kind: 'every', everyMs: parseInt(everyMs) };
      if (mode === 'edit' && prefill?.scheduleKind === 'every' && prefill.anchorMs !== undefined) {
        schedule.anchorMs = prefill.anchorMs;
      }
    } else {
      const { value, initial, original } = atTime;
      if (!value.trim()) { setError('Date/time required'); return; }
      // The displayed minute loses seconds and cannot distinguish the two sides of a DST overlap.
      if (original && value === initial) {
        schedule = { kind: 'at', at: original };
      } else {
        const parsedAt = new Date(value);
        if (Number.isNaN(parsedAt.getTime())) { setError('Enter a valid date/time'); return; }
        schedule = { kind: 'at', at: parsedAt.toISOString() };
      }
    }

    // Build payload
    const sessionTarget = payloadKind === 'agentTurn' ? 'isolated' : 'main';
    let payload: Record<string, unknown>;
    if (payloadKind === 'agentTurn') {
      const carried = carryModelPin(savedModelRef, model, jobId);
      if ('error' in carried) {
        setError(carried.error);
        return;
      }

      let finalMessage = message.trim();

      // Workaround: announce delivery doesn't reliably send to channels like WhatsApp.
      // Instead, append a send instruction to the agent prompt so it uses the message tool directly.
      if (deliveryMode === 'announce' && deliveryChannel && deliveryTo.trim()) {
        finalMessage += `\n\nSend the result using the message tool (channel=${deliveryChannel}, target=${deliveryTo.trim()}). Keep the message concise. After sending, respond with only: NO_REPLY`;
      }

      payload = { kind: 'agentTurn', message: finalMessage };
      if (carried.model) payload.model = carried.model;
      if (mode === 'edit') {
        if (prefill?.thinking !== undefined) payload.thinking = prefill.thinking;
        if (prefill?.timeoutSeconds !== undefined) payload.timeoutSeconds = prefill.timeoutSeconds;
      }
    } else {
      payload = { kind: 'systemEvent', text: message.trim() };
    }

    // Build delivery: use "none" when we've baked send instructions into the prompt
    const hasInlineDelivery = payloadKind === 'agentTurn' && deliveryMode === 'announce' && deliveryChannel && deliveryTo.trim();
    const delivery: Record<string, unknown> = { mode: hasInlineDelivery ? 'none' : deliveryMode };
    if (deliveryMode === 'announce' && !hasInlineDelivery) {
      if (deliveryChannel) delivery.channel = deliveryChannel;
      if (deliveryTo.trim()) delivery.to = deliveryTo.trim();
    }
    if (mode === 'edit' && prefill?.delivery?.bestEffort !== undefined) {
      delivery.bestEffort = prefill.delivery.bestEffort;
    }

    const job: Record<string, unknown> = {
      schedule,
      payload,
      sessionTarget,
      delivery,
      enabled: jobEnabled,
    };
    if (targetSessionKey) job.sessionKey = targetSessionKey;
    if (targetAgentId) job.agentId = targetAgentId;
    const trimmedName = name.trim();
    if (trimmedName) {
      job.name = trimmedName;
    } else if (mode === 'edit' && prefill?.name) {
      job.name = '';
    }

    setSubmitting(true);
    const ok = await onSubmit(job).catch(() => false);
    // The operator may have closed this instance and opened another during the request.
    if (!dialogRef.current) return;
    setSubmitting(false);

    if (ok) {
      handleClose();
    } else {
      setError(`Failed to ${mode === 'edit' ? 'update' : 'create'} cron job`);
    }
  }, [name, scheduleKind, cronExpr, cronTz, everyMs, atTime, payloadKind, targetSessionKey, targetAgentId, jobEnabled, message, model, savedModelRef, jobId, deliveryMode, deliveryChannel, deliveryTo, submitting, onSubmit, handleClose, mode, prefill, prefillChannel]);

  if (!open) return null;

  const isEdit = mode === 'edit';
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
                    value={name}
                    onChange={e => setName(e.target.value)}
                    placeholder="Morning status digest"
                    className="cockpit-input"
                  />
                </div>

                <div className="flex flex-col gap-1">
                  <span className="cockpit-field-label">Schedule type</span>
                  <CronSelect
                    value={scheduleKind}
                    onChange={e => setScheduleKind(e.target.value as ScheduleKind)}
                    aria-label="Schedule type"
                  >
                    <option value="every">Recurring interval</option>
                    <option value="cron">Cron expression</option>
                    <option value="at">One-shot at time</option>
                  </CronSelect>
                </div>
              </div>

              {scheduleKind === 'cron' && (
                <div className="grid gap-3 sm:grid-cols-2">
                  <div className="flex flex-col gap-1">
                    <label htmlFor="cron-expr" className="cockpit-field-label">Cron expression</label>
                    <input
                      id="cron-expr"
                      type="text"
                      value={cronExpr}
                      onChange={e => setCronExpr(e.target.value)}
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
                      value={cronTz}
                      onChange={e => setCronTz(e.target.value)}
                      placeholder="Europe/Berlin"
                      className="cockpit-input cockpit-input-mono"
                    />
                    <span className="cockpit-field-hint">Blank uses the server timezone.</span>
                  </div>
                </div>
              )}

              {scheduleKind === 'every' && (
                <div className="flex flex-col gap-1">
                  <span className="cockpit-field-label">Interval</span>
                  <CronSelect
                    value={everyMs}
                    onChange={e => setEveryMs(e.target.value)}
                    aria-label="Interval"
                  >
                    {!INTERVAL_PRESETS.some((option) => option.value === everyMs) && everyMs && (
                      <option value={everyMs}>{formatCustomInterval(Number(everyMs))}</option>
                    )}
                    {INTERVAL_PRESETS.map((option) => (
                      <option key={option.value} value={option.value}>{option.label}</option>
                    ))}
                  </CronSelect>
                  <span className="cockpit-field-hint">Best for recurring checks and summaries.</span>
                </div>
              )}

              {scheduleKind === 'at' && (
                <div className="flex flex-col gap-1">
                  <label htmlFor="cron-at-time" className="cockpit-field-label">Date &amp; time</label>
                  <input
                    id="cron-at-time"
                    type="datetime-local"
                    value={atTime.value}
                    onChange={e => setAtTime({ ...atTime, value: e.target.value })}
                    className="cockpit-input cockpit-input-mono [&::-webkit-calendar-picker-indicator]:opacity-70 [&::-webkit-calendar-picker-indicator]:hover:opacity-100"
                  />
                  <span className="cockpit-field-hint">Use this for a single future run.</span>
                </div>
              )}
            </SectionShell>

            <SectionShell
              title="How it runs"
              description={`Cron jobs currently run under ${jobAgentName}'s main agent. Choose whether the work happens in a private cron session or posts into the main thread.`}
            >
              <div className="flex flex-col gap-1">
                <span className="cockpit-field-label">Execution type</span>
                <CronSelect
                  value={payloadKind}
                  onChange={e => setPayloadKind(e.target.value as PayloadKind)}
                  aria-label="Payload type"
                >
                  <option value="agentTurn">Agent task (private run)</option>
                  <option value="systemEvent">System event (post into root)</option>
                </CronSelect>
              </div>
              <div className="cockpit-note">
                {payloadKind === 'agentTurn'
                  ? `Agent tasks run in their own private cron session beneath ${jobAgentName}'s main agent and keep the main thread clean.`
                  : `System events post directly into ${jobAgentName}'s main thread and suit reminders or lightweight alerts.`}
              </div>
            </SectionShell>
          </div>

          <div className="space-y-4">
            <SectionShell
              title={payloadKind === 'agentTurn' ? 'What the agent should do' : 'What the event should say'}
              description={payloadKind === 'agentTurn'
                ? 'Write the task the same way you would brief a teammate.'
                : 'Write the message that should appear when the schedule fires.'}
            >
              <div className="flex flex-col gap-1">
                <label htmlFor="cron-message" className="cockpit-field-label">
                  {payloadKind === 'agentTurn' ? 'Prompt' : 'Event text'}
                </label>
                {/* The brief is the operator's words: an operator window that warms while you type */}
                <div className="nerve-window-frame">
                  <div className="nerve-window rounded-[3px]">
                    <textarea
                      id="cron-message"
                      value={message}
                      onChange={e => setMessage(e.target.value)}
                      rows={3}
                      placeholder={payloadKind === 'agentTurn' ? 'Check my inbox, summarize the important items, and flag anything that needs a reply.' : 'Reminder: standup in 10 minutes.'}
                      className="block min-h-[118px] w-full resize-y border-0 bg-transparent px-3 py-2 text-[0.867rem] leading-relaxed text-foreground outline-none placeholder:text-muted-foreground"
                    />
                  </div>
                </div>
              </div>

              {payloadKind === 'agentTurn' && models.length > 0 && (
                <div className="flex flex-col gap-1">
                  <span className="cockpit-field-label">Model</span>
                  <CronSelect
                    value={model}
                    onChange={e => setModel(e.target.value)}
                    aria-label="Model"
                  >
                    {models.map((option) => (
                      <option key={option.value || 'default-model'} value={option.value}>{option.label}</option>
                    ))}
                  </CronSelect>
                  <span className="cockpit-field-hint">Leave this on default unless the job needs a specific model.</span>
                </div>
              )}
            </SectionShell>

            {payloadKind === 'agentTurn' && (
              <SectionShell
                title="What happens after it finishes"
                description="Choose whether the result stays in Nerve or gets sent out."
              >
                <div className="flex flex-col gap-1">
                  <span className="cockpit-field-label">Result handling</span>
                  <CronSelect
                    value={deliveryMode}
                    onChange={e => setDeliveryMode(e.target.value as DeliveryMode)}
                    aria-label="Delivery mode"
                  >
                    <option value="announce">Send result to a channel</option>
                    <option value="none">Keep it inside Nerve</option>
                  </CronSelect>
                </div>

                {deliveryMode === 'none' && (
                  <div className="cockpit-note">
                    The result stays in the session transcript for later review.
                  </div>
                )}

                {deliveryMode === 'announce' && (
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
                            value={deliveryChannel}
                            onChange={e => setDeliveryChannel(e.target.value)}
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
                            value={deliveryTo}
                            onChange={e => setDeliveryTo(e.target.value)}
                            placeholder={CHANNEL_PLACEHOLDERS[deliveryChannel] || 'recipient ID'}
                            className="cockpit-input cockpit-input-mono"
                          />
                        </div>
                      </div>
                    )}
                    <div className="cockpit-note">
                      Nerve appends the delivery instruction so the agent can send the result directly when it finishes.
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
                {deliveryMode === 'announce'
                  ? `Send to ${deliveryTo.trim() || 'the default recipient'} via ${CHANNEL_LABELS[deliveryChannel] || deliveryChannel || 'the default channel'}`
                  : 'Keep the result inside Nerve'}
              </p>
              <div className="flex items-center justify-end gap-2">
                <Button type="button" variant="outline" size="sm" onClick={handleClose} disabled={submitting}>
                  Cancel
                </Button>
                <Button type="submit" size="sm" disabled={submitting} className="sm:shrink-0">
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
