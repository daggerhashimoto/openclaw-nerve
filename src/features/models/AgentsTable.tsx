import { memo } from 'react';
import { Pane } from '@/components/ui/Pane';
import { nameHueStyle } from '@/lib/agentColors';
import { cn } from '@/lib/utils';
import { useBoard } from './board';
import { PlaceValues } from './places';
import { settingKey, type Setting, type SettingKind } from './settings';
import { usePlaceButton } from './usePlaceButton';

const COLUMNS = [
  { kind: 'main', label: 'Default' },
  { kind: 'chat', label: 'Main chat' },
  { kind: 'sub', label: 'Subagents' },
] as const satisfies ReadonlyArray<{ kind: SettingKind; label: string }>;

function Cell({ setting, label, row, column }: { setting: Setting; label: string; row: number; column: number }) {
  const button = usePlaceButton(setting);
  return (
    <button {...button} className="models-cell" data-label={label} data-row={row} data-column={column}>
      <PlaceValues setting={setting} />
    </button>
  );
}

/** Everyone's defaults and each agent's three settings. Values follow from above and from the left. */
export const AgentsTable = memo(function AgentsTable({ shows }: { shows: (setting: Setting) => boolean }) {
  const { board, nameOf, hueOf, isLive, pick } = useBoard();
  const agentIds = [...new Set([...board.settings.values()].filter(({ kind }) => kind === 'main').map(({ agentId }) => agentId))];
  const rows = agentIds.filter((id) => COLUMNS.some(({ kind }) => {
    const setting = board.settings.get(settingKey(kind, id));
    return setting && shows(setting);
  }));
  if (rows.length === 0) return null;

  const named = agentIds.filter((id): id is string => id !== null);
  const pickColumn = (kind: SettingKind, label: string) => {
    const keys = named.map((id) => settingKey(kind, id)).filter((key) => board.settings.has(key));
    pick(keys, { who: label, what: `${keys.length} agents` });
  };

  return (
    <section className="models-table" aria-label="Agents">
      <div className="models-head">
        <h2>Agents</h2>
        {COLUMNS.map(({ kind, label }) => (
          <button key={kind} type="button" className="models-column" title={`Select ${label.toLowerCase()} for every agent`} onClick={() => pickColumn(kind, label)}>
            {label}
          </button>
        ))}
      </div>
      {rows.map((id, row) => {
        const live = id !== null && COLUMNS.some(({ kind }) => {
          const setting = board.settings.get(settingKey(kind, id));
          return setting && isLive(setting);
        });
        return (
          <div className="models-row" key={id ?? ''}>
            {id === null ? (
              <div className="models-who">
                <span className="pane invisible" aria-hidden="true" />
                <strong>Everyone</strong>
              </div>
            ) : (
              <button
                type="button"
                className="models-who"
                title={`Select everything ${nameOf(id)} runs on`}
                onClick={() => pick(COLUMNS.map(({ kind }) => settingKey(kind, id)), { who: nameOf(id), what: 'All its settings', agentId: id })}
              >
                <Pane state={live ? 'live' : 'off'} hue={hueOf(id)} label={live ? 'Running' : 'Idle'} />
                <span className="name-hued truncate font-display font-semibold" style={nameHueStyle(hueOf(id))}>{nameOf(id)}</span>
              </button>
            )}
            {COLUMNS.map(({ kind, label }, column) => {
              const setting = board.settings.get(settingKey(kind, id));
              if (setting) return <Cell key={kind} setting={setting} label={label} row={row} column={column} />;
              return (
                <span key={kind} className={cn('models-cell', id === null && 'models-cell-none')} data-label={label}>
                  {id !== null && <span className="models-effort" data-follows="true">No chat yet</span>}
                </span>
              );
            })}
          </div>
        );
      })}
      <p className="models-foot">Dim values follow the default above or beside them.</p>
    </section>
  );
});
