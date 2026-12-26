import { useEffect, useId, useMemo, useRef, useState, type ComponentProps } from 'react';
import { Check, ChevronDown, Command, Ellipsis, Search, X } from 'lucide-react';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { Button } from '@/components/ui/button';
import { Choice } from '@/components/ui/Choice';
import { Input } from '@/components/ui/input';
import { Lamp } from '@/components/ui/Lamp';
import { Menu, MenuChoice, MenuChoices, MenuContent, MenuItem, MenuLabel, MenuRule, MenuTrigger } from '@/components/ui/Menu';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/Popover';
import { ProviderIcon } from '@/components/ui/ProviderIcon';
import { ToolButton } from '@/components/ui/ToolButton';
import { isComposing } from '@/lib/isComposing';
import { modelDisplay } from '@/lib/modelLabels';
import type { UseModelEffortReturn } from '../components/useModelEffort';
import { BoxRow } from './BoxRow';
import type { Column } from './useColumn';

/** Keep the catalog's complete label for speech, including aliases and disambiguating ids. */
function ModelChoice({ option, ...props }: ComponentProps<'button'> & { option: UseModelEffortReturn['modelOptions'][number] }) {
  const { label, source } = option;
  const display = source && modelDisplay(source);
  const hint = display && label.slice(display.short.length);
  return (
    <button
      type="button" role="option" tabIndex={-1} className="menu-item box-model-choice"
      aria-label={label} title={label} onMouseDown={(event) => event.preventDefault()} {...props}
    >
      <span className="box-model-line">
        {source?.provider && <ProviderIcon provider={source.provider} className="box-model-icon" />}
        <span>{display?.name ?? label}{hint && <span className="box-model-hint">{hint}</span>}</span>
      </span>
      <span className="menu-item-side type-small">{display?.harness}<Check className="box-model-check" aria-hidden="true" /></span>
    </button>
  );
}

const capital = (word: string) => word.charAt(0).toUpperCase() + word.slice(1);

interface MenuState {
  modelName: string;
  modelOff: boolean;
  modelTitle?: string;
  effortName: string;
  effortOff: boolean;
  effortTitle: string;
}

/** What the two menus say and whether they work. */
function describe(model: UseModelEffortReturn): MenuState {
  const { modelOptions, controlsDisabled, modelChangeUnavailable = false, effortChangeUnavailable = false, effortUnavailableReason, uiError } = model;
  const none = modelOptions.length === 0;
  return {
    modelName: none ? 'No configured models' : model.selectedModelParts?.name ?? model.selectedModelLabel,
    modelOff: controlsDisabled || modelChangeUnavailable || none,
    modelTitle: controlsDisabled ? 'Connect to gateway to change model' : modelChangeUnavailable ? 'Not available on this gateway' : uiError || model.selectedModelTitle || undefined,
    effortName: capital(model.selectedEffortLabel ?? model.selectedEffort),
    effortOff: controlsDisabled || effortChangeUnavailable || Boolean(effortUnavailableReason),
    effortTitle: controlsDisabled ? 'Connect to gateway to change effort' : effortChangeUnavailable ? 'Not available on this gateway' : effortUnavailableReason ?? 'How hard the model thinks',
  };
}

interface MenuProps {
  model: UseModelEffortReturn;
  column: Column;
  onCommands?: () => void;
}

/** The field keeps focus while the cursor moves. Only a click or Enter commits a model. */
function ModelPicker({ model, say, column, onCommands }: MenuProps & { say: MenuState }) {
  const slim = column === 'slim';
  const field = useRef<HTMLInputElement>(null);
  const highlighted = useRef<HTMLButtonElement>(null);
  const listId = useId();
  const [query, setQuery] = useState<string | null>(null);
  const [cursor, setCursor] = useState<string>();
  const open = query !== null;
  const needle = query?.trim().toLowerCase();
  const { modelOptions, selectedModel, selectedModelProvider } = model;
  const matches = useMemo(() => {
    if (!open) return [];
    if (!needle) return modelOptions;
    return modelOptions.filter(({ label, value, source }) =>
      label.toLowerCase().includes(needle) || value.toLowerCase().includes(needle)
      || source?.id.toLowerCase().includes(needle) || source?.provider?.toLowerCase().includes(needle)
      || source?.providerName?.toLowerCase().includes(needle) || source?.name?.toLowerCase().includes(needle)
      || source?.alias?.toLowerCase().includes(needle));
  }, [open, needle, modelOptions]);
  const wanted = cursor ?? (needle ? undefined : selectedModel);
  const index = Math.max(0, matches.findIndex((option) => option.value === wanted));
  const current = matches[index]?.value;
  useEffect(() => {
    highlighted.current?.scrollIntoView?.({ block: 'nearest' });
  }, [index, current, needle]);

  const filter = (text: string | null) => {
    setQuery(text);
    setCursor(undefined);
  };
  const pick = (value: string) => {
    if (say.modelOff) return;
    filter(null);
    void model.handleModelChange(value);
  };

  return (
    <Popover open={open} onOpenChange={(next) => filter(next ? '' : null)}>
      <PopoverTrigger>
        <ToolButton
          disabled={!slim && say.modelOff}
          label={slim ? 'More' : `Model, ${say.modelName}`}
          title={slim ? 'Commands, model and effort' : say.modelTitle}
          icon={slim ? Ellipsis : undefined}
          word={!slim && <>
            {selectedModelProvider && <ProviderIcon provider={selectedModelProvider} className="box-model-icon" />}
            <span className="box-picked">{say.modelName}</span>
            <ChevronDown className="box-caret" aria-hidden="true" />
          </>}
          onKeyDown={(event) => {
            if (isComposing(event) || event.ctrlKey || event.altKey || event.metaKey) return;
            const typed = event.key.length === 1 && event.key !== ' ';
            if (!typed && !['Enter', ' ', 'ArrowDown', 'ArrowUp'].includes(event.key)) return;
            event.preventDefault();
            event.stopPropagation();
            if (!event.repeat) filter(typed ? event.key : '');
          }}
        />
      </PopoverTrigger>
      <PopoverContent
        align="end" side="top" className="box-model-menu" aria-label={slim ? 'Commands, model and effort' : 'Choose model'}
        onOpenAutoFocus={(event) => {
          if (!say.modelOff) { event.preventDefault(); field.current?.focus(); }
        }}
        onEscapeKeyDown={(event) => { if (event.isComposing || event.keyCode === 229) event.preventDefault(); }}
      >
        <Input
          ref={field} icon={Search} className="shrink-0" placeholder="Search models" aria-label="Search models"
          role="combobox" aria-expanded={open} aria-controls={listId} aria-autocomplete="list"
          aria-activedescendant={current ? `${listId}-${index}` : undefined}
          autoComplete="off" spellCheck={false} disabled={say.modelOff} value={query ?? ''}
          onChange={(event) => filter(event.target.value)}
          end={query && <ToolButton icon={X} label="Clear model search" onClick={() => { filter(''); field.current?.focus(); }} />}
          onKeyDown={(event) => {
            if (isComposing(event)) return;
            const { key } = event;
            if (key === 'Enter') {
              event.preventDefault();
              event.stopPropagation();
              if (current && !event.repeat) pick(current);
            } else if (key === 'ArrowDown' || key === 'ArrowUp') {
              event.preventDefault();
              event.stopPropagation();
              const next = matches[index + (key === 'ArrowDown' ? 1 : -1)];
              if (next) setCursor(next.value);
            } else if (!query && (key === 'Home' || key === 'End')) {
              event.preventDefault();
              setCursor(matches[key === 'Home' ? 0 : matches.length - 1]?.value);
            }
          }}
        />
        {slim && (
          <div className="box-model-extras">
            {onCommands && <ToolButton icon={Command} word label="Commands" onClick={() => { filter(null); onCommands(); }} />}
            <span className="type-small">{say.effortOff ? `Effort: ${say.effortTitle}` : 'Effort'}</span>
            <Choice
              label="Effort" value={model.selectedEffort} options={model.effortOptions} disabled={say.effortOff}
              onChange={(value) => { filter(null); void model.handleEffortChange(value); }}
            />
          </div>
        )}
        <div role="listbox" id={listId} aria-label="Model" className="min-h-0 overflow-y-auto overscroll-contain">
          {matches.map((option, i) => (
            <ModelChoice
              key={option.value} option={option} id={`${listId}-${i}`} disabled={say.modelOff}
              ref={i === index ? highlighted : undefined} data-highlighted={i === index ? '' : undefined}
              aria-selected={option.value === selectedModel} onClick={() => pick(option.value)}
            />
          ))}
        </div>
        {!matches.length && <p role="status" className="menu-label type-small">{modelOptions.length ? 'No matching models' : 'No configured models'}</p>}
      </PopoverContent>
    </Popover>
  );
}

/** Model and effort in the bar. In a narrow column effort stands behind three dots with Commands, on phones the model too. */
export function ModelMenus({ model, column, onCommands }: MenuProps) {
  const say = describe(model);
  const picker = <ModelPicker model={model} say={say} column={column} onCommands={onCommands} />;
  if (column === 'slim') return picker;
  const efforts = (
    <MenuChoices label="Effort" value={model.selectedEffort} onValueChange={model.handleEffortChange}>
      {model.effortOptions.map(({ value, label }) => <MenuChoice key={value} value={value} disabled={say.effortOff}>{label}</MenuChoice>)}
    </MenuChoices>
  );
  return (
    <>
      {picker}
      <Menu>
        {column === 'wide' ? (
          <MenuTrigger disabled={say.effortOff}>
            <ToolButton
              label={`Effort, ${say.effortName}`} title={say.effortTitle}
              word={<><span className="box-picked">{say.effortName}</span><ChevronDown className="box-caret" aria-hidden="true" /></>}
            />
          </MenuTrigger>
        ) : <MenuTrigger><ToolButton icon={Ellipsis} label="More" title="Commands and effort" /></MenuTrigger>}
        <MenuContent align="end" side="top">
          {column === 'narrow' && (
            <>
              {onCommands && <><MenuItem icon={Command} side="⌘K" onSelect={onCommands}>Commands</MenuItem><MenuRule /></>}
              <MenuLabel>{say.effortOff ? `Effort: ${say.effortTitle}` : 'Effort'}</MenuLabel>
            </>
          )}
          {efforts}
        </MenuContent>
      </Menu>
    </>
  );
}

/** What came of a change of model or effort, as lines in the box, and the question it can ask first. */
export function ModelNotes({ model }: { model: UseModelEffortReturn }) {
  const { uiError, newChatOffer, startNewChatOnModel, nativePermissionsPrompt, confirmNativePermissions, declineNativePermissions } = model;
  return (
    <>
      {(uiError || newChatOffer) && (
        <BoxRow
          role={uiError ? 'alert' : undefined}
          tone={uiError ? 'failed' : undefined}
          mark={<Lamp state={uiError ? 'error' : 'off'} />}
          // This chat cannot switch to the picked model; a new one with the same agent can start on it
          actions={newChatOffer && (
            <Button size="small" title={`Start a new chat with this agent on ${newChatOffer.name}`} data-testid="chat-new-chat-on-model" onClick={() => { void startNewChatOnModel(); }}>
              New chat on {newChatOffer.name}
            </Button>
          )}
        >
          {uiError}
        </BoxRow>
      )}
      {/* A native agent cannot run under this chat's permissions: the gateway lets the operator move this one
          chat to the agent's own, as the Control UI asks */}
      <ConfirmDialog
        open={Boolean(nativePermissionsPrompt)}
        title={nativePermissionsPrompt?.title ?? ''}
        message={nativePermissionsPrompt?.message ?? ''}
        confirmLabel={nativePermissionsPrompt?.confirmLabel}
        onConfirm={() => { void confirmNativePermissions(); }}
        onCancel={declineNativePermissions}
        variant="danger"
      />
    </>
  );
}
