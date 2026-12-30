import { useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { Check, Download, Moon, Search, Sun, Trash2, Upload, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { ToolButton } from '@/components/ui/ToolButton';
import type { ToastMessage } from '@/hooks/useToast';
import { themeGallery } from '@/lib/themeGallery';
import { importGalleryTheme, importThemeFile } from '@/lib/themeImport';
import { updatePalettes, type LocalPalette } from '@/lib/themeLibrary';
import { DEFAULT_THEME, localTheme, themes, type Theme, type ThemeName } from '@/lib/themes';
import { useInstalledThemes } from '@/lib/useInstalledThemes';
import { SettingNote } from './parts';

interface ThemePickerProps {
  value: ThemeName;
  onChange: (theme: Theme) => void;
  /** Removing or restoring a theme must not roll back other appearance settings. */
  setTheme: (name: ThemeName) => void;
  tell?: (message: ToastMessage) => void;
}

const builtins = Object.values(themes);

function searchKey(text: string) {
  return text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/[\s-]+/g, ' ').trim();
}

function Swatch({ background, foreground, accent, scheme }: Pick<LocalPalette, 'background' | 'foreground' | 'accent' | 'scheme'>) {
  const Scheme = scheme === 'light' ? Sun : Moon;
  return (
    <span className="theme-sample" aria-hidden="true" style={{ backgroundColor: background, color: foreground }}>
      <span className="type-card" style={{ color: 'inherit' }}>Aa</span>
      <span className="theme-sample-lines"><i /><i style={{ backgroundColor: accent }} /></span>
      <Scheme size={14} />
    </span>
  );
}

/** One Tab stop among matching radios, even when the active theme is filtered out. */
export function ThemePicker({ value, onChange, setTheme, tell }: ThemePickerProps) {
  const search = useRef<HTMLInputElement>(null);
  const file = useRef<HTMLInputElement>(null);
  const group = useRef<HTMLDivElement>(null);
  const [query, setQuery] = useState('');
  const [galleryOpen, setGalleryOpen] = useState(false);
  const [busy, setBusy] = useState('');
  const [message, setMessage] = useState<{ text: string; error?: boolean }>();
  const installed = useInstalledThemes();
  const choices = useMemo(() => [...installed.map(localTheme), ...builtins], [installed]);
  const term = searchKey(query);
  const matches = choices.filter(({ label, scheme }) => searchKey(`${label} ${scheme}`).includes(term));
  const gallery = themeGallery.filter(({ name, type }) => searchKey(`${name} ${type}`).includes(term));
  const tabStop = matches.find((item) => item.name === value) ?? matches[0];

  function clear() {
    setQuery('');
    search.current?.focus();
  }

  function move(event: KeyboardEvent<HTMLButtonElement>, at: number) {
    const count = matches.length;
    const to = {
      ArrowRight: (at + 1) % count, ArrowDown: (at + 1) % count,
      ArrowLeft: (at - 1 + count) % count, ArrowUp: (at - 1 + count) % count,
      Home: 0, End: count - 1,
    }[event.key];
    if (to === undefined) return;
    event.preventDefault();
    onChange(matches[to]);
    group.current?.querySelectorAll<HTMLElement>('[role="radio"]')[to]?.focus();
  }

  function save(add: LocalPalette[], remove?: LocalPalette['name']) {
    try {
      updatePalettes(add, remove);
      return true;
    } catch (error) {
      const text = error instanceof Error && !(error instanceof DOMException) ? error.message : 'Allow site storage or free up space to save themes.';
      setMessage({ text, error: true });
      return false;
    }
  }

  async function add(source: File | string) {
    setBusy(typeof source === 'string' ? source : 'file');
    setMessage(undefined);
    try {
      // Reopening the same file should surface the existing pick, not fill the library with copies.
      const entries = typeof source === 'string' ? [await importGalleryTheme(source)] : (await importThemeFile(source)).map((entry) =>
        installed.find((item) => item.label === entry.label && item.scheme === entry.scheme && item.background === entry.background
          && item.foreground === entry.foreground && item.accent === entry.accent) ?? entry);
      if (!save(entries)) return;
      setQuery('');
      setMessage({ text: `Added ${entries.map((item) => item.label).join(' and ')}. Pick a preview to use it.` });
      requestAnimationFrame(() => group.current?.querySelector<HTMLElement>('[role="radio"]')?.focus());
    } catch (error) {
      const text = typeof source === 'string' ? 'Could not load this gallery theme. Try again when connected.'
        : error instanceof Error ? error.message : 'Could not read this file.';
      setMessage({ text, error: true });
    } finally {
      setBusy('');
    }
  }

  function remove(item: LocalPalette) {
    if (!save([], item.name)) return;
    setMessage(undefined);
    const active = value === item.name;
    if (active) setTheme(DEFAULT_THEME);
    search.current?.focus();
    tell?.({
      text: `Removed ${item.label}.`,
      undo: () => {
        if (!save([item])) return;
        if (active) setTheme(item.name);
      },
    });
  }

  return (
    <>
      <div className="theme-tools">
        <Input
          ref={search}
          icon={Search}
          type="search"
          aria-label="Search themes"
          placeholder="Search themes"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Escape' && query) {
              event.preventDefault();
              clear();
            }
          }}
          end={query && <ToolButton icon={X} label="Clear theme search" onClick={clear} />}
        />
        <Button size="row" onClick={() => file.current?.click()} busy={busy === 'file'} disabled={!!busy && busy !== 'file'}>
          <Upload aria-hidden="true" /> Import
        </Button>
        <input
          ref={file} type="file" hidden accept=".json,application/json" aria-label="Import theme JSON"
          onChange={(event) => {
            const selected = event.target.files?.[0];
            event.target.value = '';
            if (selected) void add(selected);
          }}
        />
      </div>
      <p className="type-small">Import VS Code or tweakcn JSON. Themes stay in this browser.</p>
      {message && <SettingNote state={message.error ? 'error' : 'ran'} role={message.error ? 'alert' : 'status'}>{message.text}</SettingNote>}
      {!matches.length && !gallery.length && <p className="theme-empty type-small" role="status">No themes found. Try another name or clear the search.</p>}
      {!!matches.length && (
        <div ref={group} role="radiogroup" aria-label="Theme" className="theme-picks">
          {matches.map((theme, index) => {
            const { name, label, colors, scheme } = theme;
            const picked = name === value;
            const local = installed.find((item) => item.name === name);
            return (
              <div className="theme-tile" key={name}>
                <button
                  type="button" role="radio" aria-checked={picked} aria-label={label} title={`${label} · ${scheme}`}
                  tabIndex={theme === tabStop ? 0 : -1} className="theme-pick"
                  onClick={() => onChange(theme)} onKeyDown={(event) => move(event, index)}
                >
                  <Swatch background={colors['--color-background']} foreground={colors['--color-foreground']} accent={colors['--color-purple']} scheme={scheme} />
                  <span className="theme-pick-name type-small">{picked && <Check size={13} aria-hidden="true" />}{label}</span>
                </button>
                {local && <ToolButton icon={Trash2} className="theme-remove" label={`Remove ${label}`} onClick={() => remove(local)} />}
              </div>
            );
          })}
        </div>
      )}
      {!!gallery.length && (
        <div className="theme-gallery">
          {term ? <h4 className="type-card">Theme gallery</h4> : (
            <Button size="row" aria-expanded={galleryOpen} onClick={() => setGalleryOpen(!galleryOpen)}>
              {galleryOpen ? 'Hide theme gallery' : `Browse theme gallery (${gallery.length})`}
            </Button>
          )}
          {(term || galleryOpen) && (
            <>
              <p className="type-small">Add to Nerve or download a VS Code color theme.</p>
              {gallery.map(({ id, name, background, foreground, accent, type }) => {
                const added = installed.some((item) => item.name === `custom-gallery-${id}`);
                return (
                  <div className="theme-gallery-row" key={id}>
                    <Swatch background={background} foreground={foreground} accent={accent} scheme={type} />
                    <span className="type-small">{name}</span>
                    <Button size="small" disabled={added || (!!busy && busy !== id)} busy={busy === id} aria-label={`${added ? 'Added' : 'Add'} ${name}`} onClick={() => void add(id)}>
                      {added ? 'Added' : 'Add'}
                    </Button>
                    <Button size="small" variant="quiet" asChild>
                      <a href={`/themes/${id}.json`} download={`${id}.json`} aria-label={`Download ${name}`} title={`Download ${name} for VS Code`}><Download aria-hidden="true" /> Download</a>
                    </Button>
                  </div>
                );
              })}
            </>
          )}
        </div>
      )}
    </>
  );
}
