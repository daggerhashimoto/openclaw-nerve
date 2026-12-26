/**
 * Every part of the design in every state, at /parts in a build. The first sheet is laid out like
 * the design's own sheet of parts, 900 wide at a text size of 15, so the two can be laid over each
 * other; the rest follows below it. ?theme=, ?size= and ?still=1 set the switches in its bar.
 */
import { useEffect, useState } from 'react';
import { applyTheme, themeNames, themes, type ThemeName } from '@/lib/themes';
import { Choice } from '@/components/ui/Choice';
import { Switch } from '@/components/ui/switch';
import { PartsBox } from './PartsBox';
import { PartsSheet } from './PartsSheet';
import { PartsPanel } from './PartsPanel';
import { PartsStates } from './PartsStates';
import { PartsAgentIcons } from './PartsAgentIcons';
import './parts-page.css';

const SIZES = ['10', '15', '24'] as const;
type Size = (typeof SIZES)[number];

const pick = <Value extends string>(value: string | null, among: readonly Value[], fallback: Value): Value =>
  among.find((one) => one === value) ?? fallback;

export function PartsPage() {
  const query = new URLSearchParams(window.location.search);
  const [theme, setTheme] = useState<ThemeName>(() => pick(query.get('theme'), themeNames, 'workbench-night'));
  const [size, setSize] = useState<Size>(() => pick(query.get('size'), SIZES, '15'));
  const [still, setStill] = useState(() => query.get('still') === '1');

  useEffect(() => applyTheme(theme), [theme]);
  useEffect(() => {
    document.documentElement.style.setProperty('--font-size-base', `${size}px`);
  }, [size]);
  useEffect(() => {
    if (still) document.documentElement.setAttribute('data-performance', 'on');
    else document.documentElement.removeAttribute('data-performance');
  }, [still]);

  return (
    <div className="parts-page paper-ground">
      <PartsSheet />
      <div className="parts-bar">
        <Choice
          label="Theme"
          value={theme}
          options={themeNames.map((name) => ({ value: name, label: themes[name].label }))}
          onChange={setTheme}
        />
        <Choice label="Text size" value={size} options={SIZES.map((value) => ({ value, label: value }))} onChange={setSize} />
        <span className="type-text">Hold still</span>
        <Switch checked={still} onCheckedChange={setStill} aria-label="Hold still" />
      </div>
      <PartsStates />
      <PartsAgentIcons />
      <PartsPanel />
      <PartsBox />
    </div>
  );
}
