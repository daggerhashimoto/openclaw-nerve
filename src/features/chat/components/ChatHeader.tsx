import { nameHueStyle } from '@/lib/agentColors';
import { ChevronDown, ChevronUp, PanelLeft, PanelLeftClose, PanelLeftOpen, Phone, RotateCcw, Square } from 'lucide-react';
import type { ProcessingStage } from '@/contexts/ChatContext';
import type { RunRetry } from '@/types';
import { RunRetryText } from '@/features/sessions/RunRetryText';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { InlineSelect } from '@/components/ui/InlineSelect';
import { RuleNode } from '@/components/ui/Diamond';
import { Pane } from '@/components/ui/Pane';
import { ToolButton } from '@/components/ui/ToolButton';
import { runStateLabel } from '../utils';
import { RunTime } from './RunClock';
import { useModelEffort } from './useModelEffort';
import { useGatewayLacks } from '@/lib/gatewayMethods';

interface ChatHeaderProps {
  onReset?: () => void;
  onAbort: () => void;
  canStop?: boolean;
  processes?: React.ReactNode;
  isGenerating: boolean;
  /** The open session's agent, set as the nameplate at the head of the row. */
  agentName?: string;
  /** The session's own name when it is not the agent's (a channel peer or room, a cron job); secondary text after the nameplate. */
  sessionName?: string;
  /** Identity hue of the agent family; shows in the run-state pane while idle. */
  agentHue?: string;
  /** What the agent is doing while it generates. */
  processingStage?: ProcessingStage;
  /** Description of the tool currently running, if any. */
  currentToolDescription?: string | null;
  /** The run waits to ask a failing model again: said in place of the run state. */
  retry?: RunRetry | null;
  /** Elapsed time of the current run in milliseconds. */
  elapsedMs?: number;
  /** File explorer toggle button shown on smaller layouts. */
  onToggleFileBrowser?: () => void;
  /** Whether the file explorer is currently collapsed. */
  isFileBrowserCollapsed?: boolean;
  /** Mobile top bar toggle handler. */
  onToggleMobileTopBar?: () => void;
  /** Whether the mobile top bar is currently hidden. */
  isMobileTopBarHidden?: boolean;
  /** Open a realtime voice call with this session's agent. */
  onCall?: () => void;
}

/** Compact outline button used for Stop and Reset in the session header. */
const headerButtonClass =
  'inline-flex min-h-[44px] min-w-[44px] shrink-0 items-center justify-center gap-1.5 rounded-[3px] border border-border bg-transparent px-2.5 text-[0.8rem] font-medium text-foreground transition-colors duration-[120ms] hover:bg-raised sm:min-h-[1.467rem] sm:min-w-0 sm:px-2';

/** Flat select trigger: sentence-case text on a raised plate with no drawn border, 22px on desktop.
 *  Fills its slot so it truncates with it instead of running under the next control. */
const selectTriggerClass =
  'min-h-[44px] w-full rounded-[3px] border-transparent bg-raised px-2 py-0 font-sans text-[0.8rem] text-foreground sm:min-h-[1.467rem] sm:px-2 sm:py-0 sm:text-[0.8rem]';

/**
 * Session header: one row naming the agent, its model and effort, and what it
 * is doing right now. A lit live pane and blue text while the agent works; a
 * dark pane and "Idle" otherwise.
 *
 * Model and effort state management is delegated to useModelEffort();
 * this component is purely presentational plus event wiring.
 */
export function ChatHeader({
  onReset,
  onAbort,
  canStop = true,
  processes,
  isGenerating,
  agentName = 'Agent',
  sessionName,
  agentHue,
  processingStage = null,
  currentToolDescription = null,
  retry,
  elapsedMs = 0,
  onToggleFileBrowser,
  isFileBrowserCollapsed = true,
  onToggleMobileTopBar,
  isMobileTopBarHidden = false,
  onCall,
}: ChatHeaderProps) {
  // Optional buttons whose gateway method is known to be absent are not offered at all.
  const resetAbsent = useGatewayLacks('sessions.reset');
  const callAbsent = useGatewayLacks('talk.catalog', 'talk.client.create');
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

  const modelSelectorDisabled = controlsDisabled || modelChangeUnavailable || modelOptions.length === 0;
  const visibleModelOptions = modelOptions.length > 0
    ? modelOptions
    : [{ value: '', label: 'No configured models' }];

  // The closed select reads `<Harness> - <Model>` where there is room. A phone has none, so it shows
  // the model alone; the harness is in the tooltip and in the open list.
  const modelButtonLabel = modelOptions.length === 0
    ? undefined
    : selectedModelParts?.harness
      ? (
        <>
          <span className="max-sm:hidden">{selectedModelParts.harness} - </span>
          {selectedModelParts.name}
        </>
      )
      : selectedModelParts?.name ?? selectedModelLabel;

  // Beside its neighbours the header is as high as theirs, so one line runs across all columns
  const inColumn = !onToggleMobileTopBar;
  const showToolDescription = isGenerating && processingStage === 'tool_use' && Boolean(currentToolDescription);

  return (
    <div
      data-column-head
      className={`nerve-chat-header relative shrink-0 ${inColumn ? 'column-head pl-[1.6rem] pr-[1.0667rem]' : '@container border-b border-border py-0 pl-2 pr-1 max-sm:py-1 sm:pl-3'} ${agentHue ? 'room-hued' : ''}`}
      style={agentHue ? ({ '--room-hue': agentHue } as React.CSSProperties) : undefined}
    >
      {inColumn && onToggleFileBrowser && (
        <ToolButton
          icon={PanelLeft}
          label="Show files"
          title="Show files (Ctrl+B)"
          className="-ml-[0.6rem] mr-[0.8rem]"
          data-files-tool
          onClick={onToggleFileBrowser}
        />
      )}
      {/* The header is the query container; this row follows its width, not the viewport's, so a
          narrow centre column on a desktop gets the same treatment as a phone. */}
      <div className={`flex min-h-[var(--row-unit)] items-center gap-x-2 gap-y-1.5 overflow-x-auto whitespace-nowrap [scrollbar-gutter:auto] ${inColumn ? 'min-w-0 flex-1' : '@max-[40rem]:flex-wrap @max-[40rem]:overflow-x-visible'}`}>
        {/* Identity and chrome toggles: on narrow headers this sits on the first row beside Call and Reset. */}
        <div className={`flex items-center gap-1.5 ${inColumn ? 'min-w-[8rem] shrink' : 'min-w-0 flex-initial @max-[40rem]:flex-1 @max-[40rem]:basis-0'}`}>
          {/* Mobile chrome controls: separate side-by-side 44px targets so neither button is crushed. */}
          {onToggleMobileTopBar ? (
            <div className="flex shrink-0 items-center gap-1">
              <button
                type="button"
                onClick={onToggleMobileTopBar}
                className="inline-flex min-h-[44px] min-w-[44px] shrink-0 items-center justify-center rounded-[3px] border border-border bg-card text-muted-foreground transition-colors duration-[120ms] hover:bg-raised hover:text-foreground sm:min-h-[1.467rem] sm:min-w-[1.467rem]"
                title={isMobileTopBarHidden ? 'Show header controls' : 'Hide header controls'}
                aria-label={isMobileTopBarHidden ? 'Show header controls' : 'Hide header controls'}
              >
                {isMobileTopBarHidden ? <ChevronDown size={14} /> : <ChevronUp size={14} />}
              </button>
              <button
                type="button"
                data-files-tool
                onClick={onToggleFileBrowser}
                disabled={!onToggleFileBrowser}
                className="inline-flex min-h-[44px] min-w-[44px] shrink-0 items-center justify-center rounded-[3px] border border-border bg-card text-muted-foreground transition-colors duration-[120ms] hover:bg-raised hover:text-foreground disabled:pointer-events-none disabled:opacity-35 sm:min-h-[1.467rem] sm:min-w-[1.467rem]"
                title={`${isFileBrowserCollapsed ? 'Show' : 'Hide'} files (Ctrl+B)`}
                aria-label={`${isFileBrowserCollapsed ? 'Show' : 'Hide'} files`}
              >
                {isFileBrowserCollapsed ? <PanelLeftOpen size={14} /> : <PanelLeftClose size={14} />}
              </button>
            </div>
          ) : null}

          <span className={`nerve-nameplate min-w-0 max-w-[7rem] shrink truncate @max-[40rem]:max-w-none @max-[40rem]:shrink text-foreground sm:max-w-[16rem] ${agentHue ? 'name-hued' : ''}`} style={nameHueStyle(agentHue)} title={agentName}>
            {agentName}
          </span>
          {/* Which session of the agent is open, when the session has a name of its own. Secondary
              text in the reading face: it names a room, not a speaker, and gives up width first. */}
          {sessionName && (
            <span
              className="min-w-0 max-w-[6rem] shrink-[3] truncate text-[0.8rem] text-muted-foreground sm:max-w-[14rem]"
              title={sessionName}
              data-testid="chat-session-name"
            >
              {sessionName}
            </span>
          )}
        </div>

        {/* Model and Effort controls: inline on wide headers, dedicated wrapped row on narrow/mobile headers so they stay legible at 15px and 20px font scaling. */}
        <div className="flex min-w-0 shrink items-center gap-1.5 @max-[40rem]:order-2 @max-[40rem]:w-full @max-[40rem]:basis-full">
          <div className="min-w-0 @max-[40rem]:flex-1">
            <InlineSelect
              value={selectedModel}
              onChange={handleModelChange}
              ariaLabel="Model"
              disabled={modelSelectorDisabled}
              title={controlsDisabled ? 'Connect to gateway to change model' : modelChangeUnavailable ? 'Not available on this gateway' : uiError || selectedModelTitle || undefined}
              triggerClassName={`max-w-full sm:max-w-[15rem] ${selectTriggerClass}`}
              menuClassName="min-w-[180px] sm:min-w-[220px]"
              displayLabel={modelButtonLabel}
              options={visibleModelOptions}
            />
          </div>
          <div className="min-w-0 shrink-0 @max-[40rem]:max-w-[45%]">
            <InlineSelect
              value={selectedEffort}
              onChange={handleEffortChange}
              ariaLabel="Effort"
              disabled={controlsDisabled || effortChangeUnavailable || Boolean(effortUnavailableReason)}
              title={controlsDisabled ? 'Connect to gateway to change effort' : effortChangeUnavailable ? 'Not available on this gateway' : effortUnavailableReason ?? undefined}
              triggerClassName={`max-w-full sm:max-w-none ${selectTriggerClass}`}
              displayLabel={selectedEffortLabel}
              options={effortOptions}
            />
          </div>
        </div>

        {/* A failed model or effort change. Beside the selectors on a wide header; on a narrow one it
            takes its own row and wraps, so a phone shows the whole reason. */}
        {uiError && (
          <span
            className="flex min-w-0 max-w-[220px] items-center gap-1.5 text-[0.8rem] text-destructive @max-[40rem]:order-last @max-[40rem]:max-w-none @max-[40rem]:basis-full"
            title={uiError}
            role="alert"
          >
            <Pane state="error" size="sm" />
            <span className="truncate @max-[40rem]:whitespace-normal">{uiError}</span>
          </span>
        )}
        {/* The chat cannot switch to the picked model; a new chat with the same agent can start on it. */}
        {newChatOffer && (
          <button
            type="button"
            onClick={() => { void startNewChatOnModel(); }}
            title={`Start a new chat with this agent on ${newChatOffer.name}`}
            className={`${headerButtonClass} @max-[40rem]:order-last`}
            data-testid="chat-new-chat-on-model"
          >
            <span>New chat on {newChatOffer.name}</span>
          </button>
        )}

        {/* Run state: lit while the agent works, dark when idle. Never narrower than its words and clock,
            so it cannot run under the buttons. On a narrow header a run takes its own second row with
            Stop at its end; idle it is just the dark pane. */}
        <div
          className={`flex min-h-[1.467rem] flex-1 items-center gap-2 px-1 text-[0.8rem] @max-[40rem]:px-0 ${
            isGenerating ? '@max-[40rem]:order-last @max-[40rem]:basis-full' : '@max-[40rem]:flex-none'
          }`}
          data-testid="chat-run-state"
          data-state={isGenerating ? 'live' : 'off'}
        >
          <Pane state={isGenerating ? 'live' : 'off'} hue={agentHue} />
          {isGenerating ? (
            <>
              {retry ? (
                <RunRetryText retry={retry} className="w-0 min-w-0 flex-1 truncate text-live-text" />
              ) : showToolDescription ? (
                <span className="w-0 min-w-0 flex-1 truncate text-live-text" title={currentToolDescription ?? undefined}>
                  {currentToolDescription}
                </span>
              ) : (
                <span className="shrink-0 text-live-text">{runStateLabel(processingStage)}</span>
              )}
              <span className="ml-auto shrink-0 font-mono tabular text-live-text"><RunTime fallback={elapsedMs} /></span>
              {canStop && <button
                type="button"
                onClick={onAbort}
                aria-label="Stop generating"
                title="Stop this reply. Background processes are separate."
                className={headerButtonClass}
              >
                <Square size={12} aria-hidden="true" />
                <span>Stop</span>
              </button>}
            </>
          ) : (
            <span className="text-muted-foreground @max-[40rem]:sr-only">Idle</span>
          )}
        </div>

        {processes}
        {onCall && !callAbsent && (
          <button
            type="button"
            onClick={onCall}
            title="Call the agent"
            aria-label="Call the agent"
            className={headerButtonClass}
            data-testid="chat-call-button"
          >
            <Phone size={12} aria-hidden="true" />
            <span className="hidden @min-[40rem]:inline">Call</span>
          </button>
        )}

        {onReset && !resetAbsent && (
          <button
            type="button"
            onClick={() => onReset()}
            title="Reset session (start fresh)"
            aria-label="Reset session"
            className={headerButtonClass}
          >
            <RotateCcw size={12} aria-hidden="true" />
            <span className="hidden @min-[40rem]:inline">Reset</span>
          </button>
        )}
      </div>

      {/* A native agent (Antigravity, say) cannot run under this chat's permissions: the gateway
          lets the operator move this one chat to the agent's own, as the Control UI asks. */}
      <ConfirmDialog
        open={Boolean(nativePermissionsPrompt)}
        title={nativePermissionsPrompt?.title ?? ''}
        message={nativePermissionsPrompt?.message ?? ''}
        confirmLabel={nativePermissionsPrompt?.confirmLabel}
        onConfirm={() => { void confirmNativePermissions(); }}
        onCancel={declineNativePermissions}
        variant="danger"
      />
      <RuleNode className="center-node under-strip top-[calc(100%-0.5px)]" />
    </div>
  );
}
