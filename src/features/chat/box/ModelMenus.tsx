import type { ReactNode } from 'react';
import { Check, ChevronDown, Command, Ellipsis } from 'lucide-react';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { Button } from '@/components/ui/button';
import { Lamp } from '@/components/ui/Lamp';
import { Menu, MenuChoice, MenuChoices, MenuContent, MenuItem, MenuLabel, MenuRule, MenuTrigger } from '@/components/ui/Menu';
import { ProviderIcon } from '@/components/ui/ProviderIcon';
import { ToolButton } from '@/components/ui/ToolButton';
import { modelDisplay } from '@/lib/modelLabels';
import type { UseModelEffortReturn } from '../components/useModelEffort';
import { BoxRow } from './BoxRow';
import type { Column } from './useColumn';

/** Keep the catalog's complete label for typeahead and speech, including aliases and disambiguating ids. */
function ModelChoice({ option, disabled }: { option: UseModelEffortReturn['modelOptions'][number]; disabled: boolean }) {
  const { value, label, source } = option;
  const display = source && modelDisplay(source);
  const hint = display && label.slice(display.short.length);
  return (
    <MenuChoice
      className="box-model-choice"
      value={value}
      disabled={disabled}
      aria-label={label}
      title={label}
      textValue={label}
      side={<>{display?.harness}<Check className="box-model-check" aria-hidden="true" /></>}
    >
      <span className="box-model-line">
        {source?.provider && <ProviderIcon provider={source.provider} className="box-model-icon" />}
        <span>{display?.name ?? label}{hint && <span className="box-model-hint">{hint}</span>}</span>
      </span>
    </MenuChoice>
  );
}

interface PickerProps {
  label: string;
  shown: string;
  provider?: string;
  title?: string;
  disabled: boolean;
  children: ReactNode;
}

/** A word in the bar with an arrow: the choice as it is, and a menu to change it. */
function Picker({ label, shown, provider, title, disabled, children }: PickerProps) {
  return (
    <Menu>
      <MenuTrigger disabled={disabled}>
        <ToolButton
          label={`${label}, ${shown}`}
          word={<>
            {provider && <ProviderIcon provider={provider} className="box-model-icon" />}
            <span className="box-picked">{shown}</span>
            <ChevronDown className="box-caret" aria-hidden="true" />
          </>}
          title={title}
        />
      </MenuTrigger>
      <MenuContent align="end" side="top" className={label === 'Model' ? 'box-model-menu' : undefined}>{children}</MenuContent>
    </Menu>
  );
}

const capital = (word: string) => word.charAt(0).toUpperCase() + word.slice(1);

/** What the two menus say and whether they work. */
function describe(model: UseModelEffortReturn) {
  const { modelOptions, controlsDisabled, modelChangeUnavailable = false, effortChangeUnavailable = false, effortUnavailableReason, uiError } = model;
  const none = modelOptions.length === 0;
  return {
    models: none ? [{ value: '', label: 'No configured models' }] : modelOptions,
    modelName: none ? 'No configured models' : model.selectedModelParts?.name ?? model.selectedModelLabel,
    modelOff: controlsDisabled || modelChangeUnavailable || none,
    modelTitle: controlsDisabled ? 'Connect to gateway to change model' : modelChangeUnavailable ? 'Not available on this gateway' : uiError || model.selectedModelTitle || undefined,
    effortName: capital(model.selectedEffortLabel ?? model.selectedEffort),
    effortOff: controlsDisabled || effortChangeUnavailable || Boolean(effortUnavailableReason),
    effortTitle: controlsDisabled ? 'Connect to gateway to change effort' : effortChangeUnavailable ? 'Not available on this gateway' : effortUnavailableReason ?? 'How hard the model thinks',
  };
}

/** Model and effort in the bar. In a narrow column effort stands behind three dots with Commands, on phones the model too. */
export function ModelMenus({ model, column, onCommands }: { model: UseModelEffortReturn; column: Column; onCommands?: () => void }) {
  const say = describe(model);
  const models = (
    <MenuChoices label="Model" value={model.selectedModel} onValueChange={model.handleModelChange}>
      {say.models.map((option) => <ModelChoice key={option.value} option={option} disabled={say.modelOff} />)}
    </MenuChoices>
  );
  const efforts = (
    <MenuChoices label="Effort" value={model.selectedEffort} onValueChange={model.handleEffortChange}>
      {model.effortOptions.map(({ value, label }) => <MenuChoice key={value} value={value} disabled={say.effortOff}>{label}</MenuChoice>)}
    </MenuChoices>
  );
  return (
    <>
      {column !== 'slim' && <Picker label="Model" shown={say.modelName} provider={model.selectedModelProvider} title={say.modelTitle} disabled={say.modelOff}>{models}</Picker>}
      {column === 'wide'
        ? <Picker label="Effort" shown={say.effortName} title={say.effortTitle} disabled={say.effortOff}>{efforts}</Picker>
        : (
          <Menu>
            <MenuTrigger><ToolButton icon={Ellipsis} label="More" title={column === 'slim' ? 'Commands, model and effort' : 'Commands and effort'} /></MenuTrigger>
            <MenuContent align="end" side="top" className={column === 'slim' ? 'box-model-menu' : undefined}>
              {onCommands && <><MenuItem icon={Command} side="⌘K" onSelect={onCommands}>Commands</MenuItem><MenuRule /></>}
              <MenuLabel>{say.effortOff ? `Effort: ${say.effortTitle}` : 'Effort'}</MenuLabel>
              {efforts}
              {column === 'slim' && <><MenuRule /><MenuLabel>Model</MenuLabel>{models}</>}
            </MenuContent>
          </Menu>
        )}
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
