/** What every tab of Settings is made of: named parts with a rule between them, and rows in them. */
import './settings.css';
import { useId, type ReactNode } from 'react';
import { Lamp, type LampState } from '@/components/ui/Lamp';
import { Switch } from '@/components/ui/switch';
import { cn } from '@/lib/utils';

interface SettingsPartProps {
  name: string;
  /** Small words at the right of the name, such as Saved. */
  side?: ReactNode;
  children: ReactNode;
}

/** A part of a tab: its name in the heading face, its rows below. */
export function SettingsPart({ name, side, children }: SettingsPartProps) {
  const id = useId();
  return (
    <section className="settings-part" aria-labelledby={id}>
      <div className="settings-part-head">
        <h3 id={id} className="type-card">{name}</h3>
        {side}
      </div>
      {children}
    </section>
  );
}

interface SettingRowProps {
  label: ReactNode;
  /** One sentence about it, small. */
  hint?: ReactNode;
  /** The id of the words, so that a control can be named by them. */
  labelId?: string;
  /** The label is for the field of this id. */
  htmlFor?: string;
  /** The control stands under the words and takes the whole width. */
  stacked?: boolean;
  /** The control. */
  children?: ReactNode;
}

/** One thing to set: words at the left, its control at the right or below. */
export function SettingRow({ label, hint, labelId, htmlFor, stacked = false, children }: SettingRowProps) {
  const Label = htmlFor ? 'label' : 'span';
  return (
    <div className="setting-row" data-stacked={stacked ? '' : undefined}>
      <div className="min-w-0">
        <Label id={labelId} htmlFor={htmlFor} className="type-text block text-heading">{label}</Label>
        {hint && <p className="type-small">{hint}</p>}
      </div>
      {children}
    </div>
  );
}

interface SwitchRowProps {
  label: string;
  hint?: ReactNode;
  checked: boolean;
  onChange: () => void;
  disabled?: boolean;
}

/** Something that is on or off. The words are part of what a press reaches. */
export function SwitchRow({ label, hint, checked, onChange, disabled }: SwitchRowProps) {
  const id = useId();
  return (
    <SettingRow label={label} hint={hint} htmlFor={id}>
      <Switch id={id} checked={checked} onCheckedChange={onChange} disabled={disabled} aria-label={label} />
    </SettingRow>
  );
}

interface SettingNoteProps {
  state: Extract<LampState, 'live' | 'operator' | 'error' | 'ran'>;
  /** It is about something that just failed or needs an answer now. */
  role?: 'alert' | 'status';
  children: ReactNode;
  /** What can be done about it. */
  action?: ReactNode;
}

/** A line about the setting above it: a lamp, what is so, and what to do. */
export function SettingNote({ state, role, children, action }: SettingNoteProps) {
  return (
    <div role={role} className="setting-note">
      <Lamp state={state} className="mt-[0.2667rem]" />
      <div className={cn('type-small min-w-0 flex-1', state === 'error' ? 'text-red-text' : 'text-foreground')}>{children}</div>
      {action}
    </div>
  );
}
