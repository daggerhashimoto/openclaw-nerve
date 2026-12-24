import { useEffect, useId, useState } from 'react';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { Switch } from '@/components/ui/switch';
import type { HiddenRows } from './hiddenRows';
import { fetchGatewayRoute, gatewayLacksNow } from '@/lib/gatewayMethods';

/** A cron row the agents column lists, for the dialog's own switch. */
export interface CronRowOption {
  key: string;
  /** The name of the agent the cron runs under, as its root row reads. */
  agent: string;
  /** The row's own label, used when the job's name cannot be read. */
  label: string;
}

interface HideRowsDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Messaging apps with chats in the column, by their key name ("telegram"). */
  channels: readonly string[];
  crons: readonly CronRowOption[];
  hidden: HiddenRows;
  onChange: (next: HiddenRows) => void;
  /** Opens the window that deletes old subagents, for those who want them gone and not only out of sight. */
  onDeleteOld?: () => void;
}

const CHANNEL_NAMES: Record<string, string> = {
  telegram: 'Telegram', whatsapp: 'WhatsApp', discord: 'Discord', slack: 'Slack', signal: 'Signal',
  imessage: 'iMessage', bluebubbles: 'iMessage', googlechat: 'Google Chat', msteams: 'Teams', matrix: 'Matrix',
};

function channelName(channel: string): string {
  return Object.hasOwn(CHANNEL_NAMES, channel) ? CHANNEL_NAMES[channel] : channel.charAt(0).toUpperCase() + channel.slice(1);
}

/** The job id in a cron session key: `agent:<id>:cron:<jobId>`. */
function jobIdOf(sessionKey: string): string {
  return sessionKey.split(':')[3] ?? '';
}

/**
 * Job names by id, read when the dialog opens. A cron session's own label is often just its
 * agent's name ("Lifestyle" three times), so the dialog names each cron by its job instead.
 */
function useCronJobNames(open: boolean): ReadonlyMap<string, string> {
  const [names, setNames] = useState<ReadonlyMap<string, string>>(() => new Map());
  useEffect(() => {
    // A gateway without cron.list has no job names to give
    if (!open || gatewayLacksNow('cron.list')) return;
    const controller = new AbortController();
    fetchGatewayRoute('/api/crons', { signal: controller.signal })
      .then((res) => (res.ok ? res.json() : null))
      .then((data: { result?: { jobs?: unknown[]; details?: { jobs?: unknown[] } } } | null) => {
        const jobs = data?.result?.jobs ?? data?.result?.details?.jobs ?? [];
        const next = new Map<string, string>();
        for (const job of jobs as Array<Record<string, unknown>>) {
          const id = typeof job.id === 'string' ? job.id : typeof job.jobId === 'string' ? job.jobId : '';
          const name = typeof job.name === 'string' && job.name.trim() ? job.name.trim()
            : typeof job.label === 'string' && job.label.trim() ? job.label.trim() : '';
          if (id && name) next.set(id, name);
        }
        setNames(next);
      })
      .catch(() => {
        // Unread names leave each cron on its row label.
      });
    return () => controller.abort();
  }, [open]);
  return names;
}

function HideRow({ label, hint, checked, disabled = false, indent = false, onCheckedChange }: {
  label: string;
  hint?: string;
  checked: boolean;
  disabled?: boolean;
  indent?: boolean;
  onCheckedChange: (checked: boolean) => void;
}) {
  const id = useId();
  return (
    <div className={indent ? 'flex items-center gap-3 py-2 pl-4' : 'flex items-center gap-3 py-2.5'}>
      <label htmlFor={id} className={disabled ? 'min-w-0 flex-1 cursor-default' : 'min-w-0 flex-1 cursor-pointer'}>
        <span className={indent ? 'type-text block truncate' : 'type-text block text-heading'}>{label}</span>
        {hint && <span className="type-small block">{hint}</span>}
      </label>
      <Switch id={id} checked={checked} disabled={disabled} onCheckedChange={onCheckedChange} />
    </div>
  );
}

/** Choose which subagents and crons the agents column leaves out. Changes apply as they are made. */
export function HideRowsDialog({ open, onOpenChange, channels, crons, hidden, onChange, onDeleteOld }: HideRowsDialogProps) {
  const jobNames = useCronJobNames(open);

  const setCron = (key: string, hide: boolean) => {
    const others = hidden.cronKeys.filter((cronKey) => cronKey !== key);
    onChange({ ...hidden, cronKeys: hide ? [...others, key] : others });
  };

  const setChannel = (channel: string, hide: boolean) => {
    const others = hidden.channels.filter((name) => name !== channel);
    onChange({ ...hidden, channels: hide ? [...others, channel] : others });
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[calc(100dvh-1.067rem-env(safe-area-inset-top,0px)-env(safe-area-inset-bottom,0px))] overflow-y-auto overscroll-contain sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Hide in Agents</DialogTitle>
          <DialogDescription>
            Hidden rows leave this column only. The Desk and the Crons tab still show them, and a row you have open stays.
          </DialogDescription>
        </DialogHeader>

        <div className="divide-y divide-border border-y border-border">
          <HideRow
            label="All subagents"
            hint="Every agent's subagents and what they started"
            checked={hidden.subagents}
            onCheckedChange={(checked) => onChange({ ...hidden, subagents: checked })}
          />
          {onDeleteOld && (
            <div className="flex items-center gap-3 py-2.5">
              <span className="min-w-0 flex-1">
                <span className="type-text block text-heading">Old subagents</span>
                <span className="type-small block">Delete them together instead of hiding them</span>
              </span>
              <Button size="small" type="button" onClick={onDeleteOld}>Delete old ones</Button>
            </div>
          )}
          {channels.map((channel) => (
            <HideRow
              key={channel}
              label={`${channelName(channel)} chats`}
              hint={`Every chat with an agent through ${channelName(channel)}`}
              checked={hidden.channels.includes(channel)}
              onCheckedChange={(checked) => setChannel(channel, checked)}
            />
          ))}
          <div>
            <HideRow
              label="All crons"
              hint="Every cron and its runs, also crons made later"
              checked={hidden.crons}
              onCheckedChange={(checked) => onChange({ ...hidden, crons: checked })}
            />
            {crons.length > 0 && (
              <div className="pb-1.5" role="group" aria-label="Crons">
                {crons.map((cron) => (
                  <HideRow
                    key={cron.key}
                    indent
                    label={`${cron.agent}, ${jobNames.get(jobIdOf(cron.key)) ?? cron.label}`}
                    checked={hidden.crons || hidden.cronKeys.includes(cron.key)}
                    disabled={hidden.crons}
                    onCheckedChange={(checked) => setCron(cron.key, checked)}
                  />
                ))}
              </div>
            )}
          </div>
        </div>

        <DialogFooter>
          <Button variant="main" type="button" onClick={() => onOpenChange(false)}>Done</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
