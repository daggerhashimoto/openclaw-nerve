import { useRef, useState, type CSSProperties } from 'react';
import { InlineSelect } from '@/components/ui/InlineSelect';
import { useSettings, type Appearance } from '@/contexts/SettingsContext';
import { themes, themeNames, type ThemeName } from '@/lib/themes';
import { DEFAULT_FONT, fonts, fontNames, previewFont, type FontName } from '@/lib/fonts';

interface Props {
  onThemeApplied: () => void;
  sizes: { value: string; label: string }[];
  triggerClassName: string;
  menuClassName: string;
}

export function NightAppearance({ sizes, onThemeApplied, ...style }: Props) {
  const { theme, font, fontSize, applyAppearance } = useSettings();
  const [draft, setDraft] = useState<Appearance | null>(null);
  const [failed, setFailed] = useState(false);
  const controls = useRef<HTMLDivElement>(null);
  const lastEdited = useRef<HTMLButtonElement | null>(null);
  const current = draft ?? { theme, font, fontSize };
  const sample = themes[current.theme];
  const workbench = sample.world === 'workbench';
  const changed = current.theme !== theme || current.font !== font || current.fontSize !== fontSize;
  function edit(change: Partial<Appearance>) {
    const label = change.theme !== undefined ? 'Select theme' : change.font !== undefined ? 'Select font' : 'Select font size';
    lastEdited.current = controls.current?.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`) ?? null;
    setFailed(false);
    setDraft({ ...current, ...change });
  }
  function finishPreview(replacingTheme: boolean) {
    // Cancel disappears and Apply becomes disabled. A theme swap remounts
    // these selectors, so the parent handles that case after layout.
    if (replacingTheme) onThemeApplied();
    else lastEdited.current?.focus();
    setDraft(null);
    setFailed(false);
  }
  function save() {
    if (!applyAppearance(current)) {
      setFailed(true);
      return;
    }
    finishPreview(current.theme !== theme);
  }
  const sampleStyle: CSSProperties = {
    ...sample.colors,
    colorScheme: sample.scheme,
    fontFamily: current.font === DEFAULT_FONT && workbench ? "'iA Writer Quattro S', sans-serif" : fonts[current.font].family,
    fontSize: current.fontSize,
  };

  return (
    <section className="night-appearance" aria-label="Appearance preview">
      <div className="night-sample" aria-label="Sample conversation" role="group" style={sampleStyle}>
        <div>
          <strong style={{ fontFamily: workbench ? "'IBM Plex Serif', Georgia, serif" : 'inherit' }}>Studio</strong>
          <span>Just now</span>
        </div>
        <p>The release notes are ready for review.</p>
        <span aria-hidden="true">View changes</span>
      </div>
      <div className="night-preferences" ref={controls}>
        <div><span>Theme</span>
          <InlineSelect {...style} ariaLabel="Select theme" value={current.theme}
            options={themeNames.map(name => ({ value: name, label: themes[name].label }))}
            onChange={value => edit({ theme: value as ThemeName })} />
        </div>
        <div><span>UI font</span>
          <InlineSelect {...style} ariaLabel="Select font" value={current.font}
            options={fontNames.map(name => ({ value: name, label: fonts[name].label }))}
            onChange={value => { previewFont(value as FontName); edit({ font: value as FontName }); }} />
        </div>
        <div><span>Font size</span>
          <InlineSelect {...style} ariaLabel="Select font size" value={String(current.fontSize)}
            options={sizes} onChange={value => edit({ fontSize: Number(value) })} />
        </div>
      </div>
      {failed && <p role="alert">Couldn’t save your appearance. Allow site storage or free up space, then try again.</p>}
      <div className="night-apply">
        <span role="status">{changed ? 'Preview only' : 'Current appearance'}</span>
        {changed && <button type="button" className="shell-chip" onClick={() => finishPreview(false)}>Cancel</button>}
        <button type="button" disabled={!changed} onClick={save}>{failed ? 'Try again' : 'Apply'}</button>
      </div>
    </section>
  );
}
