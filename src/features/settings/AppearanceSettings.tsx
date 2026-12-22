import { useLayoutEffect, useRef } from 'react';
import { Monitor, Eye, Type, ALargeSmall, Code2, Columns3, Command, Gauge, Cpu, SlidersHorizontal } from 'lucide-react';
import { Switch } from '@/components/ui/switch';
import { InlineSelect } from '@/components/ui/InlineSelect';
import { NightAppearance } from './NightAppearance';
import { useSettings } from '@/contexts/SettingsContext';
import { themes, themeNames, type ThemeName } from '@/lib/themes';
import { fonts, fontNames, type FontName } from '@/lib/fonts';

const INLINE_SELECT_TRIGGER_CLASS =
  'min-h-11 w-full justify-between rounded-[3px] border-transparent bg-raised px-2 py-1 text-left text-[0.867rem] font-sans text-foreground sm:min-h-[var(--row-unit)] sm:min-w-[148px] sm:py-0 sm:text-[0.867rem]';
const INLINE_SELECT_MENU_CLASS =
  'rounded-[3px] border-border bg-popover py-1 nerve-menu-shadow';

const EDITOR_FONT_SIZE_OPTIONS = [
  { value: '10', label: '10px' },
  { value: '11', label: '11px' },
  { value: '12', label: '12px' },
  { value: '13', label: '13px (default)' },
  { value: '14', label: '14px' },
  { value: '15', label: '15px' },
  { value: '16', label: '16px' },
  { value: '17', label: '17px' },
  { value: '18', label: '18px' },
  { value: '20', label: '20px' },
  { value: '22', label: '22px' },
  { value: '24', label: '24px' },
];

const FONT_SIZE_OPTIONS = [
  { value: '10', label: '10px' },
  { value: '11', label: '11px' },
  { value: '12', label: '12px' },
  { value: '13', label: '13px' },
  { value: '14', label: '14px' },
  { value: '15', label: '15px (default)' },
  { value: '16', label: '16px' },
  { value: '17', label: '17px' },
  { value: '18', label: '18px' },
  { value: '20', label: '20px' },
  { value: '22', label: '22px' },
  { value: '24', label: '24px' },
];

/** Settings section for theme, font, font size, and panel visibility. */
export function AppearanceSettings() {
  const {
    showHiddenWorkspaceEntries,
    toggleShowHiddenWorkspaceEntries,
    commandPaletteButtonVisible,
    toggleCommandPaletteButtonVisible,
    kanbanVisible,
    toggleKanbanVisible,
    modelsVisible,
    toggleModelsVisible,
    performanceMode,
    togglePerformanceMode,
    showSystemResources,
    toggleShowSystemResources,
    theme,
    setTheme,
    font,
    setFont,
    fontSize,
    setFontSize,
    editorFontSize,
    setEditorFontSize,
  } = useSettings();

  const section = useRef<HTMLDivElement>(null);
  const focusTheme = useRef(false);
  const restoreThemeFocus = () => { focusTheme.current = true; };
  useLayoutEffect(() => {
    if (!focusTheme.current) return;
    focusTheme.current = false;
    section.current?.querySelector<HTMLButtonElement>('button[aria-label="Select theme"]')?.focus();
  }, [theme]);

  const handleThemeChange = (next: string) => {
    if (next === 'workbench-night') restoreThemeFocus();
    setTheme(next as ThemeName);
  };

  const handleFontChange = (next: string) => {
    setFont(next as FontName);
  };

  return (
    <div ref={section} className="space-y-0">
      {theme === 'workbench-night' && (
        <NightAppearance sizes={FONT_SIZE_OPTIONS} onThemeApplied={restoreThemeFocus}
          triggerClassName={INLINE_SELECT_TRIGGER_CLASS} menuClassName={INLINE_SELECT_MENU_CLASS} />
      )}
      {/* Performance mode */}
      <div className="settings-row items-start justify-between">
        <div className="flex items-center gap-3">
          <Gauge size={14} className={performanceMode ? 'text-muted-foreground' : 'text-muted-foreground'} aria-hidden="true" />
          <div className="flex flex-col">
            <span className="text-[0.867rem] font-medium text-foreground" id="performance-mode-label">Performance mode</span>
            <span className="text-[0.8rem] text-muted-foreground">Freeze cosmetic live visuals and use slower shell timers.</span>
          </div>
        </div>
        <Switch
          checked={performanceMode}
          onCheckedChange={togglePerformanceMode}
          aria-labelledby="performance-mode-label"
        />
      </div>

      {theme !== 'workbench-night' && <>
        {/* Theme selector: all registered worlds */}
        <div className="settings-row items-start justify-between">
          <div className="flex min-w-0 items-start gap-3">
            <Monitor size={14} className="text-muted-foreground" />
            <div className="flex flex-col">
              <span className="text-[0.867rem] font-medium text-foreground">Theme</span>
              <span className="text-[0.8rem] text-muted-foreground">Choose Night, Daylight or either Workbench theme.</span>
            </div>
          </div>
          <div className="relative w-full sm:w-auto">
            <InlineSelect
              value={theme}
              onChange={handleThemeChange}
              options={themeNames.map((name) => ({ value: name, label: themes[name].label }))}
              ariaLabel="Select theme"
              triggerClassName={INLINE_SELECT_TRIGGER_CLASS}
              menuClassName={INLINE_SELECT_MENU_CLASS}
            />
          </div>
        </div>

        {/* Font selector */}
        <div className="settings-row items-start justify-between">
          <div className="flex min-w-0 items-start gap-3">
            <Type size={14} className="text-muted-foreground" />
            <div className="flex flex-col">
              <span className="text-[0.867rem] font-medium text-foreground">UI font</span>
              <span className="text-[0.8rem] text-muted-foreground">Code blocks stay monospace</span>
            </div>
          </div>
          <div className="relative w-full sm:w-auto">
            <InlineSelect
              value={font}
              onChange={handleFontChange}
              options={fontNames.map((name) => ({ value: name, label: fonts[name].label }))}
              ariaLabel="Select font"
              triggerClassName={INLINE_SELECT_TRIGGER_CLASS}
              menuClassName={INLINE_SELECT_MENU_CLASS}
            />
          </div>
        </div>

        {/* Font size selector */}
        <div className="settings-row items-start justify-between">
          <div className="flex min-w-0 items-start gap-3">
            <ALargeSmall size={14} className="text-muted-foreground" />
            <div className="flex flex-col">
              <span className="text-[0.867rem] font-medium text-foreground">Font size</span>
              <span className="text-[0.8rem] text-muted-foreground">Base size for all UI text</span>
            </div>
          </div>
          <div className="relative w-full sm:w-auto">
            <InlineSelect
              value={String(fontSize)}
              onChange={(next) => setFontSize(parseInt(next, 10))}
              options={FONT_SIZE_OPTIONS}
              ariaLabel="Select font size"
              triggerClassName={INLINE_SELECT_TRIGGER_CLASS}
              menuClassName={INLINE_SELECT_MENU_CLASS}
            />
          </div>
        </div>
      </>}

      {/* Editor font size selector */}
      <div className="settings-row items-start justify-between">
        <div className="flex min-w-0 items-start gap-3">
          <Code2 size={14} className="text-muted-foreground" />
          <div className="flex flex-col">
            <span className="text-[0.867rem] font-medium text-foreground">Editor font size</span>
            <span className="text-[0.8rem] text-muted-foreground">Size for the code editor</span>
          </div>
        </div>
        <div className="relative w-full sm:w-auto">
          <InlineSelect
            value={String(editorFontSize)}
            onChange={(next) => setEditorFontSize(parseInt(next, 10))}
            options={EDITOR_FONT_SIZE_OPTIONS}
            ariaLabel="Select editor font size"
            triggerClassName={INLINE_SELECT_TRIGGER_CLASS}
            menuClassName={INLINE_SELECT_MENU_CLASS}
          />
        </div>
      </div>

      {/* Host resources in the status bar */}
      <div className="settings-row items-start justify-between">
        <div className="flex items-center gap-3">
          <Cpu size={14} className="text-muted-foreground" aria-hidden="true" />
          <div className="flex flex-col">
            <span className="text-[0.867rem] font-medium text-foreground" id="system-resources-label">Show system resources in the status bar</span>
            <span className="text-[0.8rem] text-muted-foreground">CPU, memory and disk of the machine Nerve runs on. Click it for details.</span>
          </div>
        </div>
        <Switch
          checked={showSystemResources}
          onCheckedChange={toggleShowSystemResources}
          aria-labelledby="system-resources-label"
        />
      </div>

      {/* Hidden workspace entries visibility */}
      <div className="settings-row items-start justify-between">
        <div className="flex items-center gap-3">
          <Eye size={14} className={showHiddenWorkspaceEntries ? 'text-muted-foreground' : 'text-muted-foreground'} aria-hidden="true" />
          <div className="flex flex-col">
            <span className="text-[0.867rem] font-medium text-foreground" id="hidden-workspace-entries-label">Show hidden workspace entries</span>
            <span className="text-[0.8rem] text-muted-foreground">Reveal dotfiles and dotfolders in the workspace browser when you need them.</span>
          </div>
        </div>
        <Switch
          checked={showHiddenWorkspaceEntries}
          onCheckedChange={toggleShowHiddenWorkspaceEntries}
          aria-label="Toggle hidden workspace entries visibility"
        />
      </div>

      {/* Chatbox command palette visibility */}
      <div className="settings-row items-start justify-between">
        <div className="flex items-center gap-3">
          <Command size={14} className={commandPaletteButtonVisible ? 'text-muted-foreground' : 'text-muted-foreground'} aria-hidden="true" />
          <div className="flex flex-col">
            <span className="text-[0.867rem] font-medium text-foreground" id="chatbox-commands-label">Show chatbox Commands button</span>
            <span className="text-[0.8rem] text-muted-foreground">Keep the Commands launcher visible in the chat composer.</span>
          </div>
        </div>
        <Switch
          checked={commandPaletteButtonVisible}
          onCheckedChange={toggleCommandPaletteButtonVisible}
          aria-labelledby="chatbox-commands-label"
        />
      </div>

      {/* Workspace Kanban Visibility */}
      <div className="settings-row items-start justify-between">
        <div className="flex items-center gap-3">
          <Columns3 size={14} className={kanbanVisible ? 'text-muted-foreground' : 'text-muted-foreground'} aria-hidden="true" />
          <div className="flex flex-col">
            <span className="text-[0.867rem] font-medium text-foreground" id="kanban-label">Show workspace tasks</span>
            <span className="text-[0.8rem] text-muted-foreground">Toggle the Kanban view inside the workspace tabs.</span>
          </div>
        </div>
        <Switch
          checked={kanbanVisible}
          onCheckedChange={toggleKanbanVisible}
          aria-label="Toggle workspace kanban visibility"
        />
      </div>

      {/* Models view visibility */}
      <div className="settings-row items-start justify-between">
        <div className="flex items-center gap-3">
          <SlidersHorizontal size={14} className="text-muted-foreground" aria-hidden="true" />
          <div className="flex flex-col">
            <span className="text-[0.867rem] font-medium text-foreground" id="models-visible-label">Show models</span>
            <span className="text-[0.8rem] text-muted-foreground">Every model and effort in one view, beside Tasks.</span>
          </div>
        </div>
        <Switch
          checked={modelsVisible}
          onCheckedChange={toggleModelsVisible}
          aria-labelledby="models-visible-label"
        />
      </div>

    </div>
  );
}
