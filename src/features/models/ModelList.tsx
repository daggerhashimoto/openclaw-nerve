import { useState } from 'react';
import { ChevronRight, Search } from 'lucide-react';
import { Input } from '@/components/ui/input';
import { modelDisplay } from '@/lib/modelLabels';
import { useBoard } from './board';
import { PlaceLamp } from './places';
import { canUse, modelHarness, modelName, modelsInUse, ownerWords, settingWords, type ModelUse, type Setting } from './settings';
import type { SettingsModel } from './types';

/** One model something runs on: its name, what runs it, and a lamp for every place that does. */
function UsedModel({ use: { ref, keys } }: { use: ModelUse }) {
  const { board, nameOf, hot, picked } = useBoard();
  const harness = board.models.has(ref) ? modelHarness(board, ref) : 'not in the catalog';
  return (
    <>
      <span className="models-used-line">
        <span className="models-model type-mono">{modelName(board, ref)}</span>
        <span className="models-used-harness type-small">{board.twins.has(ref) ? ref : harness}</span>
        <span className="type-mono">{keys.length}</span>
      </span>
      <span className="models-panes" aria-hidden="true">
        {keys.map((key) => {
          const setting = board.settings.get(key);
          return setting && (
            <span key={key} data-place={key} data-hot={hot.has(key) || picked.has(key)} title={`${ownerWords(setting, nameOf)}, ${settingWords(setting, nameOf)}`}>
              <PlaceLamp setting={setting} />
            </span>
          );
        })}
      </span>
    </>
  );
}

/** What runs on what, while nothing is picked. A model picks everything that runs on it. */
export function InUse() {
  const { board, drafts, pick, setHot } = useBoard();
  return (
    <section aria-label="In use">
      <div className="models-head"><h2 className="type-card">In use</h2></div>
      <div className="models-used">
        {modelsInUse(board, drafts).map((use) => {
          const { ref, keys } = use;
          return (
            <button
              key={ref}
              type="button"
              className="models-used-row focus-inside"
              disabled={keys.length === 0}
              title={keys.length === 1 ? 'Select it' : `Select all ${keys.length}`}
              aria-label={`${modelName(board, ref)}, ${keys.length} ${keys.length === 1 ? 'setting' : 'settings'}. Select ${keys.length === 1 ? 'it' : 'them all'}`}
              onClick={() => pick(keys, { who: modelName(board, ref), what: keys.length === 1 ? '1 setting' : `${keys.length} settings`, isModel: true })}
              onPointerEnter={() => setHot(keys)}
              onPointerLeave={() => setHot([])}
            >
              <UsedModel use={use} />
            </button>
          );
        })}
      </div>
    </section>
  );
}

const harnessOf = (model: SettingsModel) => modelDisplay(model).harness ?? 'Other';

/** The catalog by harness: the ones already in use first, in the order of their use. */
function byHarness(models: readonly SettingsModel[], used: readonly string[]): [string, SettingsModel[]][] {
  const groups = new Map<string, SettingsModel[]>();
  for (const model of models) groups.set(harnessOf(model), [...(groups.get(harnessOf(model)) ?? []), model]);
  const rank = (harness: string) => {
    const at = used.indexOf(harness);
    return at < 0 ? used.length : at;
  };
  return [...groups].sort((a, b) => rank(a[0]) - rank(b[0]) || a[0].localeCompare(b[0]));
}

interface ModelPickerProps {
  settings: readonly Setting[];
  /** The model all of them run on, or null when they differ. */
  model: string | null;
  onPick: (ref: string) => void;
}

/** The models to pick from: those in use, then a search over everything these agents can use. */
export function ModelPicker({ settings, model, onPick }: ModelPickerProps) {
  const { board, drafts } = useBoard();
  const [query, setQuery] = useState('');
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set());
  const usable = [...board.models.values()].filter((entry) => settings.every((setting) => canUse(setting, entry)));
  const ids = new Set(usable.map(({ id }) => id));
  const used = modelsInUse(board, drafts).filter(({ ref }) => ids.has(ref));
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const found = words.length === 0 ? usable : usable.filter((entry) => {
    const text = `${modelDisplay(entry).full} ${entry.id}`.toLowerCase();
    return words.every((word) => text.includes(word));
  });
  const groups = byHarness(found, used.map(({ ref }) => harnessOf(board.models.get(ref)!)));

  if (usable.length === 0) {
    return <div className="models-picker"><p className="models-note type-small">OpenClaw lists no models to pick from.</p></div>;
  }

  return (
    <div className="models-picker">
      {words.length === 0 && (
        <div className="models-used" role="radiogroup" aria-label="Models in use">
          {used.map((use) => (
            <label key={use.ref} className="models-used-row">
              <input type="radio" name="models-used" className="sr-only" checked={model === use.ref} onChange={() => onPick(use.ref)} />
              <UsedModel use={use} />
            </label>
          ))}
        </div>
      )}
      <Input
        type="search"
        icon={Search}
        value={query}
        onChange={(event) => setQuery(event.target.value)}
        placeholder={`Search all ${usable.length} models`}
        aria-label="Search all models"
        autoComplete="off"
        className="models-find"
      />
      <div role="radiogroup" aria-label="All models">
        {groups.map(([harness, models]) => {
          const shown = words.length > 0 || open.has(harness);
          return (
            <div key={harness}>
              <button
                type="button"
                className="models-fold focus-inside"
                aria-expanded={shown}
                onClick={() => setOpen((before) => {
                  const next = new Set(before);
                  if (!next.delete(harness)) next.add(harness);
                  return next;
                })}
              >
                <ChevronRight aria-hidden="true" />
                {harness}
                <span className="type-mono">{models.length}</span>
              </button>
              {shown && models.map((entry) => (
                <label key={entry.id} className="models-option" title={entry.id}>
                  <input type="radio" name="models-all" className="sr-only" checked={model === entry.id} onChange={() => onPick(entry.id)} />
                  <span className="models-model type-mono">{modelDisplay(entry).name}</span>
                  {board.twins.has(entry.id) && <>{' '}<span className="models-used-harness type-small">{entry.id}</span></>}
                </label>
              ))}
            </div>
          );
        })}
        {found.length === 0 && <p className="models-note type-small">No model matches “{query.trim()}”.</p>}
      </div>
    </div>
  );
}
