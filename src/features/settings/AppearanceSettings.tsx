import { useRef, useState } from 'react';
import { InlineSelect } from '@/components/ui/InlineSelect';
import { useSettings, type Appearance } from '@/contexts/SettingsContext';
import type { ToastMessage } from '@/hooks/useToast';
import { resolveThemeName } from '@/lib/themes';
import { DEFAULT_FONT_SIZE, fonts, fontNames, type FontName } from '@/lib/fonts';
import { SettingNote, SettingRow, SettingsPart, SwitchRow } from './parts';
import { ThemePicker } from './ThemePicker';

const SIZES = [10, 11, 12, 13, 14, 15, 16, 17, 18, 20, 22, 24];
const sizeOptions = (usual: number) => SIZES.map((size) => ({ value: String(size), label: size === usual ? `${size}, the default` : String(size) }));
const TEXT_SIZES = sizeOptions(DEFAULT_FONT_SIZE);
const EDITOR_SIZES = sizeOptions(13);

interface AppearanceSettingsProps {
  /** Shows a toast over Settings. A pick changes the whole app at once, so each can be undone. */
  tell?: (message: ToastMessage) => void;
}

/** Settings > Appearance: the theme, the type, and what is on screen. The same for every theme. */
export function AppearanceSettings({ tell }: AppearanceSettingsProps) {
  const {
    showHiddenWorkspaceEntries, toggleShowHiddenWorkspaceEntries,
    commandPaletteButtonVisible, toggleCommandPaletteButtonVisible,
    kanbanVisible, toggleKanbanVisible,
    performanceMode, togglePerformanceMode,
    showSystemResources, toggleShowSystemResources,
    theme, setTheme, font, setFont, fontSize, setFontSize, applyAppearance,
    editorFontSize, setEditorFontSize,
  } = useSettings();
  const root = useRef<HTMLDivElement>(null);
  /** The browser refused to keep the last pick, so it holds only until the page is left. */
  const [notKept, setNotKept] = useState(false);

  function put(next: Appearance) {
    const kept = applyAppearance(next);
    setNotKept(!kept);
    if (kept) return;
    setTheme(next.theme);
    setFont(next.font);
    setFontSize(next.fontSize);
  }

  function pick(change: Partial<Appearance>, control: string, words: string) {
    const before: Appearance = { theme, font, fontSize };
    const next = { ...before, ...change };
    if (next.theme === theme && next.font === font && next.fontSize === fontSize) return;
    put(next);
    tell?.({
      text: words,
      undo: () => {
        if (resolveThemeName(before.theme) !== before.theme) return;
        put(before);
        requestAnimationFrame(() => root.current?.querySelector<HTMLElement>(control)?.focus());
      },
    });
  }

  return (
    <div ref={root}>
      <SettingsPart name="Theme">
        <ThemePicker
          value={theme}
          onChange={({ name, label }) => pick({ theme: name }, '[role="radio"][aria-checked="true"]', `The theme is ${label}.`)}
          setTheme={setTheme}
          tell={tell}
        />
        {notKept && (
          <div className="pt-[0.8rem]">
            <SettingNote state="error" role="alert">
              This browser did not keep your choice, so it lasts until you leave this page. Allow site storage or free up space, then pick again.
            </SettingNote>
          </div>
        )}
      </SettingsPart>

      <SettingsPart name="Type">
        <SettingRow label="Font" hint="For text, headings and buttons. Times and code keep their own.">
          <InlineSelect
            value={font}
            onChange={(name) => pick({ font: name as FontName }, 'button[aria-label="Font"]', `The font is ${fonts[name as FontName].label}.`)}
            options={fontNames.map((name) => ({ value: name, label: fonts[name].label }))}
            ariaLabel="Font"
            triggerClassName="setting-pick"
          />
        </SettingRow>
        <SettingRow label="Text size" hint="Everything grows with it.">
          <InlineSelect
            value={String(fontSize)}
            onChange={(size) => pick({ fontSize: Number(size) }, 'button[aria-label="Text size"]', `The text size is ${size}.`)}
            options={TEXT_SIZES}
            ariaLabel="Text size"
            triggerClassName="setting-pick"
          />
        </SettingRow>
        <SettingRow label="Text size in the editor">
          <InlineSelect
            value={String(editorFontSize)}
            onChange={(size) => setEditorFontSize(Number(size))}
            options={EDITOR_SIZES}
            ariaLabel="Text size in the editor"
            triggerClassName="setting-pick"
          />
        </SettingRow>
      </SettingsPart>

      <SettingsPart name="On screen">
        <SwitchRow label="Tasks" hint="The board, and its tab in the side panel." checked={kanbanVisible} onChange={toggleKanbanVisible} />
        <SwitchRow label="Commands in the message box" hint="A button for the list that ⌘K opens." checked={commandPaletteButtonVisible} onChange={toggleCommandPaletteButtonVisible} />
        <SwitchRow label="Hidden files" hint="Files also lists names that start with a dot." checked={showHiddenWorkspaceEntries} onChange={toggleShowHiddenWorkspaceEntries} />
        <SwitchRow label="Host in the status bar" hint="CPU, memory and disk of the machine Nerve runs on. Press them for more." checked={showSystemResources} onChange={toggleShowSystemResources} />
        <SwitchRow label="Performance mode" hint="Nothing moves by itself, and some readings are refreshed less often." checked={performanceMode} onChange={togglePerformanceMode} />
      </SettingsPart>
    </div>
  );
}
