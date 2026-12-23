import type { ReactNode } from 'react';
import { ChevronDown, Command, Ellipsis } from 'lucide-react';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { Button } from '@/components/ui/button';
import { Lamp } from '@/components/ui/Lamp';
import { Menu, MenuChoice, MenuChoices, MenuContent, MenuItem, MenuLabel, MenuRule, MenuTrigger } from '@/components/ui/Menu';
import { ToolButton } from '@/components/ui/ToolButton';
import type { UseModelEffortReturn } from '../components/useModelEffort';
import { BoxRow } from './BoxRow';
import type { Column } from './useColumn';

type Choice = { value: string; label: string };

function Choices({ label, value, options, onPick, disabled }: { label: string; value: string; options: Choice[]; onPick: (value: string) => void; disabled?: boolean }) {
  return (
    <MenuChoices label={label} value={value} onValueChange={onPick}>
      {options.map((option) => <MenuChoice key={option.value} value={option.value} disabled={disabled}>{option.label}</MenuChoice>)}
    </MenuChoices>
  );
}

interface PickerProps {
  label: string;
  shown: string;
  title?: string;
  disabled: boolean;
  children: ReactNode;
}

/** A word in the bar with an arrow: the choice as it is, and a menu to change it. */
function Picker({ label, shown, title, disabled, children }: PickerProps) {
  return (
    <Menu>
      <MenuTrigger disabled={disabled}>
        <ToolButton
          label={`${label}, ${shown}`}
          word={<><span className="box-picked">{shown}</span><ChevronDown className="box-caret" aria-hidden="true" /></>}
          title={title}
        />
      </MenuTrigger>
      <MenuContent align="end" side="top" className="box-menu">{children}</MenuContent>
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
  const models = <Choices label="Model" value={model.selectedModel} options={say.models} disabled={say.modelOff} onPick={(value) => { void model.handleModelChange(value); }} />;
  const efforts = <Choices label="Effort" value={model.selectedEffort} options={model.effortOptions} disabled={say.effortOff} onPick={(value) => { void model.handleEffortChange(value); }} />;
  return (
    <>
      {column !== 'slim' && <Picker label="Model" shown={say.modelName} title={say.modelTitle} disabled={say.modelOff}>{models}</Picker>}
      {column === 'wide'
        ? <Picker label="Effort" shown={say.effortName} title={say.effortTitle} disabled={say.effortOff}>{efforts}</Picker>
        : (
          <Menu>
            <MenuTrigger><ToolButton icon={Ellipsis} label="More" title={column === 'slim' ? 'Commands, model and effort' : 'Commands and effort'} /></MenuTrigger>
            <MenuContent align="end" side="top" className="box-menu">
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
