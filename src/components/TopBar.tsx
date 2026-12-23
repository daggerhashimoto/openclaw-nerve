import {
  useState,
  useCallback,
  useRef,
  useEffect,
  useLayoutEffect,
  useMemo,
  lazy,
  Suspense,
  type ReactNode,
} from "react";
import {
  ArrowLeft,
  BarChart3,
  Settings,
  Users,
  Brain,
} from "lucide-react";
import type { ViewMode } from "@/features/command-palette/commands";
import type { TokenData, TokenRange } from "@/types";
import { Diamond } from "@/components/ui/Diamond";
import { Lamp } from "@/components/ui/Lamp";
import { ToolButton } from "@/components/ui/ToolButton";
import { FleetCounts } from "./FleetCounts";
import { Wordmark } from "./Wordmark";
import type { FleetCounts as Counts } from "@/lib/paneState";
import { isModalDialogOpen } from "@/lib/modalDialog";
import { useBackHandler } from "@/hooks/useBackHandler";

const TokenUsage = lazy(() =>
  import("@/features/dashboard/TokenUsage").then((m) => ({
    default: m.TokenUsage,
  })),
);

/** Identifies which dropdown panel is currently open, or `null` for none. */
type PanelId =
  | "usage"
  | "sessions"
  | "workspace"
  | null;

type PanelConfig = {
  boxClass: string;
  heightClass: string;
  contentClass: string;
};

const PANEL_CONFIG: Record<Exclude<PanelId, null> | "default", PanelConfig> = {
  // The two lists of the side panel are drawn for the bare sheet, so the sheet is their ground here too
  sessions: {
    boxClass: "bg-background w-[29.333rem] max-w-[calc(100vw-1.067rem)]",
    heightClass: "max-h-[70dvh] opacity-100",
    contentClass: "max-h-[65dvh] overflow-y-auto",
  },
  workspace: {
    boxClass: "bg-background w-[40rem] max-w-[calc(100vw-1.067rem)]",
    heightClass: "max-h-[75dvh] opacity-100",
    contentClass: "h-[70dvh] max-h-[70dvh] overflow-hidden",
  },
  // A flex column with a bounded height, so the usage panel's header and plan
  // limits hold still and only its provider rows scroll. On a screen too short
  // for that (the panel stops shrinking there), this wrapper scrolls it whole.
  usage: {
    boxClass: "w-[32rem] max-w-[calc(100vw-1.067rem)]",
    heightClass: "max-h-[min(34.667rem,75dvh)] opacity-100",
    contentClass: "flex max-h-[min(34.667rem,75dvh)] flex-col overflow-y-auto",
  },
  default: {
    boxClass: "w-[32rem] max-w-[calc(100vw-1.067rem)]",
    heightClass: "max-h-[26.667rem] opacity-100",
    contentClass: "max-h-[26.667rem] overflow-y-auto",
  },
};

/** The last panel request the bar applied. Module scope, so a bar that mounts afresh (it is
 *  unmounted while the compact top bar is hidden) does not replay a request already handled. */
let lastOpenedPanelNonce: number | null = null;

/** Props for {@link TopBar}. */
interface TopBarProps {
  /** Callback to open the settings modal. */
  onSettings: () => void;
  /** Token usage data for the usage panel (null while loading). */
  tokenData: TokenData | null;
  /** The date range `tokenData` covers, which the usage panel shows. */
  tokenRange?: TokenRange;
  /** Called when the usage panel's range switch changes the range. */
  onTokenRangeChange?: (range: TokenRange) => void;
  /** Show compact-layout panel launchers (Sessions/Workspace). */
  mobilePanelButtonsVisible?: boolean;
  /**
   * Renderable Sessions panel content (compact mode). A function gets `closePanel`, so a pick
   * can close the dropdown instead of leaving it over the chat.
   */
  sessionsPanel?: ReactNode | ((closePanel: () => void) => ReactNode);
  /** Renderable Workspace panel content (compact mode); a function gets `closePanel` too. */
  workspacePanel?: ReactNode | ((closePanel: () => void) => ReactNode);
  /** Current view mode (attention, chat, kanban or models). */
  viewMode?: ViewMode;
  /** Callback to change the view mode. */
  onViewModeChange?: (mode: ViewMode) => void;
  /** Whether the Tasks/Kanban view toggle should be shown. */
  showKanbanView?: boolean;
  /** Whether the Models view toggle should be shown. */
  showModelsView?: boolean;
  /** Model changes nobody saved yet: the Models chip lights while another view is open. */
  unsavedModels?: number;
  /** What waits, failed and works. Left out until something has been counted. */
  fleet?: Counts;
  /** What the list of agents is narrowed to by a press on a count. */
  only?: "failed" | "working" | null;
  /** A press on a count: the list of agents shows only these, or every one again. */
  onShowOnly?: (kind: "failed" | "working") => void;
  /** The way back to where the open chat was opened from. */
  back?: { label: string; onClick: () => void } | null;
  /** Open a compact-layout panel from outside. Each new `nonce` opens it once, as a tap on its launcher would. */
  openPanelRequest?: { panel: "workspace"; nonce: number } | null;
  /** Extra controls placed before Settings (for example, missed calls). */
  extraActions?: ReactNode;
  /** A control at the end of the view chips' row on a phone, where the first row has no room left. */
  phoneAction?: ReactNode;
  /** Told which dropdown panel shows, and null when none does, so its data is read only while it is on screen. */
  onPanelChange?: (panel: PanelId) => void;
}

/** The views in their order. `mode` is what the app calls them. */
const VIEWS = [
  { mode: "attention", name: "Desk" },
  { mode: "chat", name: "Chat" },
  { mode: "kanban", name: "Tasks" },
  { mode: "models", name: "Models" },
] as const satisfies readonly { mode: ViewMode; name: string }[];

/**
 * The top bar.
 *
 * From the left: the mark, the views with a diamond under the open one, the three counts of the
 * whole fleet, and after a short rule the tools. Its lower rule is drawn by the columns below it,
 * so the nodes of those columns can stand on it.
 */
export function TopBar({
  onSettings,
  tokenData,
  tokenRange,
  onTokenRangeChange,
  mobilePanelButtonsVisible = false,
  sessionsPanel,
  workspacePanel,
  viewMode = "chat",
  onViewModeChange,
  showKanbanView = true,
  showModelsView = false,
  unsavedModels = 0,
  fleet,
  only = null,
  onShowOnly,
  back,
  openPanelRequest,
  extraActions,
  phoneAction,
  onPanelChange,
}: TopBarProps) {
  const [activePanel, setActivePanel] = useState<PanelId>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const buttonsRef = useRef<HTMLDivElement>(null);

  const togglePanel = useCallback((panel: PanelId) => {
    setActivePanel((prev) => (prev === panel ? null : panel));
  }, []);

  const closePanel = useCallback(() => setActivePanel(null), []);

  // Open (never toggle closed) the panel a request names, once per nonce
  useEffect(() => {
    if (!openPanelRequest || openPanelRequest.nonce === lastOpenedPanelNonce) return;
    lastOpenedPanelNonce = openPanelRequest.nonce;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- intentional one-time sync from a request prop
    setActivePanel(openPanelRequest.panel);
  }, [openPanelRequest]);

  const isPanelAvailable = useCallback(
    (panel: PanelId) => {
      if (!panel) return true;
      if (panel === "sessions")
        return mobilePanelButtonsVisible && Boolean(sessionsPanel);
      if (panel === "workspace")
        return mobilePanelButtonsVisible && Boolean(workspacePanel);
      return true;
    },
    [
      mobilePanelButtonsVisible,
      sessionsPanel,
      workspacePanel,
    ],
  );

  const visiblePanel = useMemo<PanelId>(() => {
    if (!activePanel) return null;
    return isPanelAvailable(activePanel) ? activePanel : null;
  }, [activePanel, isPanelAvailable]);

  useEffect(() => {
    onPanelChange?.(visiblePanel);
  }, [visiblePanel, onPanelChange]);

  // What had the focus in a panel goes with it, however it closes, so what opened the panel takes it back
  const opener = useRef<HTMLElement | null>(null);
  useLayoutEffect(() => {
    const focused = document.activeElement;
    if (visiblePanel) {
      if (focused instanceof HTMLElement && focused !== document.body && !panelRef.current?.contains(focused)) opener.current = focused;
      return;
    }
    if (focused === document.body && opener.current?.isConnected) opener.current.focus();
    opener.current = null;
  }, [visiblePanel]);

  // Android hardware back closes an open dropdown panel before it changes the view.
  useBackHandler(visiblePanel !== null, () => setActivePanel(null));

  // Clear stale panel state asynchronously when panel availability changes.
  useEffect(() => {
    if (!activePanel || visiblePanel) return;
    const timer = window.setTimeout(() => setActivePanel(null), 0);
    return () => window.clearTimeout(timer);
  }, [activePanel, visiblePanel]);

  // Click outside to close
  useEffect(() => {
    if (!visiblePanel) return;
    function handleClick(e: MouseEvent) {
      const targetNode = e.target as Node;
      if (
        panelRef.current?.contains(targetNode) ||
        buttonsRef.current?.contains(targetNode)
      )
        return;

      const targetElement = e.target instanceof Element ? e.target : null;
      // The count that opened the list shows every agent when it is pressed again
      if (visiblePanel === "sessions" && targetElement?.closest(".fleet-count[aria-pressed]")) return;
      // Keep topbar panel open while interacting with modal/portal content
      // launched from inside the panel (e.g., Spawn Agent, Add Memory dialogs).
      if (
        targetElement?.closest(
          '[data-slot="dialog-content"], [data-slot="dialog-overlay"], [role="dialog"], [role="alertdialog"][aria-modal="true"], [role="listbox"], [data-radix-popper-content-wrapper]',
        )
      ) {
        return;
      }

      setActivePanel(null);
    }
    document.addEventListener("mousedown", handleClick);
    return () => document.removeEventListener("mousedown", handleClick);
  }, [visiblePanel]);

  // Escape to close, unless a field, menu or dialog in the panel already closed on that key, or a
  // dialog opened over the panel (Settings, from the bar) is showing: that one closes first and
  // the panel stays as it was. Marked used, so the app's own Escape (which stops a running reply)
  // stands down.
  useEffect(() => {
    if (!visiblePanel) return;
    function handleKey(e: KeyboardEvent) {
      if (e.key !== "Escape" || e.defaultPrevented || isModalDialogOpen()) return;
      e.preventDefault();
      // What had the focus in the panel goes with it, so the button that opened it takes it back
      if (panelRef.current?.contains(document.activeElement)) {
        buttonsRef.current?.querySelector<HTMLElement>('[aria-controls="topbar-panel"][aria-expanded="true"]')?.focus();
      }
      setActivePanel(null);
    }
    document.addEventListener("keydown", handleKey);
    return () => document.removeEventListener("keydown", handleKey);
  }, [visiblePanel]);

  const panelConfig = useMemo(() => {
    if (!visiblePanel) return PANEL_CONFIG.default;
    return PANEL_CONFIG[visiblePanel] ?? PANEL_CONFIG.default;
  }, [visiblePanel]);

  const panelBoxClass = panelConfig.boxClass;
  const panelHeightClass = visiblePanel
    ? panelConfig.heightClass
    : "max-h-0 opacity-0 pointer-events-none";
  const panelContentClass = panelConfig.contentClass;

  const showOnly = (kind: "failed" | "working") => {
    onShowOnly?.(kind);
    // Without a column for the agents, their list opens from the bar
    if (mobilePanelButtonsVisible && sessionsPanel) setActivePanel("sessions");
  };

  const views = VIEWS.filter(({ mode }) => (
    (mode !== "kanban" || showKanbanView) && (mode !== "models" || showModelsView)
  ));

  return (
    <div className="top-bar">
      <header className="top-bar-row">
        <button
          type="button"
          className="top-bar-mark"
          aria-label="Nerve, open the Desk"
          onClick={() => onViewModeChange?.("attention")}
        >
          {/* The mark fires while any agent works and rests otherwise */}
          <Wordmark still={!fleet || fleet.running === 0} />
        </button>
        {onViewModeChange && (
          <nav aria-label="Views" className="top-bar-views">
            {views.map(({ mode, name }) => {
              const open = viewMode === mode;
              const unsaved = mode === "models" && unsavedModels > 0 && !open;
              const action = `Switch to ${name.toLowerCase()} view`;
              return (
                <button
                  key={mode}
                  type="button"
                  className="view-tab"
                  onClick={() => onViewModeChange(mode)}
                  title={unsaved ? `${name} view, with changes not saved` : `${name} view`}
                  aria-label={unsaved ? `${action}, changes not saved` : action}
                  aria-pressed={open}
                  aria-current={open ? "page" : undefined}
                  data-active={open}
                >
                  {name}
                  {unsaved && <Lamp state="operator" />}
                  {open && <Diamond state="picked" className="view-mark" />}
                </button>
              );
            })}
            {phoneAction && <span className="top-bar-phone-action">{phoneAction}</span>}
          </nav>
        )}
        {back && (
          <ToolButton
            icon={ArrowLeft}
            label={back.label}
            title={back.label}
            word={<span className="top-bar-word">{back.label}</span>}
            className="top-bar-back"
            onClick={back.onClick}
          />
        )}
        {fleet && (
          <FleetCounts
            fleet={fleet}
            only={only}
            onWaiting={() => onViewModeChange?.("attention")}
            onShowOnly={showOnly}
          />
        )}
        <div ref={buttonsRef} className="top-bar-tools">
          {/* Compact layout launchers (chat-first mode) */}
          {mobilePanelButtonsVisible && sessionsPanel && (
            <ToolButton
              icon={Users}
              label="Toggle sessions panel"
              title="Sessions"
              data-opens="agents"
              aria-expanded={visiblePanel === "sessions"}
              aria-haspopup="true"
              aria-controls="topbar-panel"
              onClick={() => togglePanel("sessions")}
            />
          )}
          {mobilePanelButtonsVisible && workspacePanel && (
            <ToolButton
              icon={Brain}
              label="Toggle workspace panel"
              title="Workspace"
              data-opens="panel"
              aria-expanded={visiblePanel === "workspace"}
              aria-haspopup="true"
              aria-controls="topbar-panel"
              onClick={() => togglePanel("workspace")}
            />
          )}

          {extraActions}

          <ToolButton
            icon={BarChart3}
            label="Toggle usage panel"
            title="Usage and plan limits"
            word={<span className="top-bar-word">Usage</span>}
            className="top-bar-worded"
            aria-expanded={visiblePanel === "usage"}
            aria-haspopup="true"
            aria-controls="topbar-panel"
            onClick={() => togglePanel("usage")}
          />

          <ToolButton
            icon={Settings}
            label="Open settings"
            title="Settings"
            className="top-bar-settings"
            onClick={onSettings}
          />
        </div>
      </header>

      {/* Expandable dropdown panel */}
      <div
        ref={panelRef}
        id="topbar-panel"
        role="region"
        aria-label={visiblePanel ? `${visiblePanel} panel` : undefined}
        hidden={!visiblePanel}
        className={`surface-float absolute right-2 top-full mt-2 overflow-hidden ${panelBoxClass} ${panelHeightClass}`}
      >
        <div className={panelContentClass}>
          <Suspense
            fallback={
              <div className="type-small p-[0.8rem]">Loading…</div>
            }
          >
            {visiblePanel === "usage" && (
              <TokenUsage data={tokenData} range={tokenRange} onRangeChange={onTokenRangeChange} />
            )}
            {visiblePanel === "sessions" &&
              (typeof sessionsPanel === "function" ? sessionsPanel(closePanel) : sessionsPanel)}
            {visiblePanel === "workspace" &&
              (typeof workspacePanel === "function" ? workspacePanel(closePanel) : workspacePanel)}
          </Suspense>
        </div>
      </div>
    </div>
  );
}
