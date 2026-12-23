import { ConfirmDialog } from '@/components/ConfirmDialog';
import { Button } from '@/components/ui/button';
import { InlineSelect } from '@/components/ui/InlineSelect';
import { Lamp } from '@/components/ui/Lamp';
import { useModelEffort } from './useModelEffort';

/** Which model answers in this chat, and how hard it thinks. The choice itself is `useModelEffort`'s. */
export function ModelEffortMenus() {
  const {
    modelOptions,
    effortOptions,
    selectedModel,
    selectedModelLabel,
    selectedModelParts,
    selectedModelTitle,
    selectedEffort,
    selectedEffortLabel,
    effortUnavailableReason,
    handleModelChange,
    handleEffortChange,
    controlsDisabled,
    modelChangeUnavailable = false,
    effortChangeUnavailable = false,
    uiError,
    nativePermissionsPrompt,
    confirmNativePermissions,
    declineNativePermissions,
    newChatOffer,
    startNewChatOnModel,
  } = useModelEffort();
  const noModels = modelOptions.length === 0;

  return (
    <div className="model-menus">
      {/* A model or effort change that failed */}
      {uiError && (
        <span className="type-small flex min-w-0 items-center gap-[0.4rem] text-red-text" title={uiError} role="alert">
          <Lamp state="error" />
          <span className="truncate">{uiError}</span>
        </span>
      )}
      {/* This chat cannot switch to the picked model; a new one with the same agent can start on it */}
      {newChatOffer && (
        <Button size="small" title={`Start a new chat with this agent on ${newChatOffer.name}`} data-testid="chat-new-chat-on-model" onClick={() => { void startNewChatOnModel(); }}>
          New chat on {newChatOffer.name}
        </Button>
      )}
      <InlineSelect
        value={selectedModel}
        onChange={handleModelChange}
        ariaLabel="Model"
        disabled={controlsDisabled || modelChangeUnavailable || noModels}
        title={controlsDisabled ? 'Connect to gateway to change model' : modelChangeUnavailable ? 'Not available on this gateway' : uiError || selectedModelTitle || undefined}
        triggerClassName="max-w-[12rem]"
        menuClassName="min-w-[12rem]"
        displayLabel={noModels ? undefined : selectedModelParts?.name ?? selectedModelLabel}
        options={noModels ? [{ value: '', label: 'No configured models' }] : modelOptions}
      />
      <InlineSelect
        value={selectedEffort}
        onChange={handleEffortChange}
        ariaLabel="Effort"
        disabled={controlsDisabled || effortChangeUnavailable || Boolean(effortUnavailableReason)}
        title={controlsDisabled ? 'Connect to gateway to change effort' : effortChangeUnavailable ? 'Not available on this gateway' : effortUnavailableReason ?? undefined}
        displayLabel={selectedEffortLabel}
        options={effortOptions}
      />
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
    </div>
  );
}
