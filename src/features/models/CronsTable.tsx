import { memo, useState } from 'react';
import { AgentKey } from '@/components/ui/AgentKey';
import { WordButton } from '@/components/ui/WordButton';
import { isFailedCronStatus } from '@/features/workspace/cronStatus';
import { useBoard } from './board';
import { PlaceLamp, PlaceValues } from './places';
import { scheduleWords } from './schedule';
import { isActive, settingWords, type Setting } from './settings';
import { usePlaceButton } from './usePlaceButton';

/** The rows of this table come after any an agents table can have, for the arrow keys. */
const FIRST_ROW = 1000;

function CronRow({ setting, row }: { setting: Setting; row: number }) {
  const button = usePlaceButton(setting);
  const { nameOf } = useBoard();
  const { cron } = setting;
  if (!cron) return null;
  const failed = cron.enabled && isFailedCronStatus(cron.lastStatus ?? undefined);
  return (
    <button {...button} className="models-cron focus-inside" data-paused={!cron.enabled} data-row={row} data-column={0}>
      <span className="models-cron-name">
        <PlaceLamp setting={setting} plain />
        <span className="truncate">{settingWords(setting, nameOf)}</span>
        {/* Where there is no room for when it runs, what matters of it stays with the name. */}
        {!cron.enabled && <span className="models-cron-flag type-small">paused</span>}
        {failed && <span className="models-cron-flag type-small text-red-text">last run failed</span>}
      </span>
      <span className="models-cron-when type-small">
        {cron.enabled ? scheduleWords(cron.schedule, cron.nextRunAtMs) : 'Paused'}
        {failed && <span className="text-red-text">{cron.schedule ? ', ' : ''}last run failed</span>}
      </span>
      <span className="models-cron-values"><PlaceValues setting={setting} /></span>
    </button>
  );
}

/** Every cron that runs an agent, under the agent it runs, on the columns of the agents above. */
export const CronsTable = memo(function CronsTable({ shows, finding }: { shows: (setting: Setting) => boolean; finding: boolean }) {
  const { board, drafts, picked, nameOf, lettersOf, pick } = useBoard();
  const [showsPaused, setShowsPaused] = useState(false);
  if (board.view.crons === null) return null;

  const crons = [...board.settings.values()].filter((setting) => setting.kind === 'cron' && shows(setting));
  const active = crons.filter(isActive);
  const paused = crons.filter((setting) => !isActive(setting));
  if (finding && crons.length === 0) return null;
  // A search looks through paused crons too: they are what it may be about.
  const wanted = paused.some(({ key }) => picked.has(key) || drafts.has(key));
  const rows = finding || showsPaused || wanted ? [...active, ...paused] : active;
  const { otherCrons } = board.view;

  return (
    <section className="models-table models-crons" aria-label="Crons">
      <div className="models-head">
        <h2 className="type-card">Crons <span className="type-mono ml-[0.2667rem]">{active.length}</span></h2>
        <span />
        <span className="models-column models-cron-when type-small">Runs</span>
        <span className="models-column type-small">Model and effort</span>
      </div>
      {rows.length === 0 && <p className="models-foot type-small">No active cron runs an agent.</p>}
      {rows.map((setting, index) => {
        const before = rows[index - 1];
        const leads = !before || before.agentId !== setting.agentId || isActive(before) !== isActive(setting);
        const id = setting.agentId ?? '';
        const family = (isActive(setting) ? active : paused).filter((other) => other.agentId === id).map((other) => other.key);
        const kind = isActive(setting) ? 'cron' : 'paused cron';
        return (
          <div className="models-row" data-leads={leads && index > 0} key={setting.key}>
            {leads ? (
              <button
                type="button"
                className="models-who focus-inside"
                title={`Select ${nameOf(id)}’s ${kind}s`}
                onClick={() => pick(family, { who: nameOf(id), what: `${family.length} ${kind}${family.length === 1 ? '' : 's'}`, agentId: id })}
              >
                <AgentKey name={nameOf(id)} letters={lettersOf(id)} decorative />
                <span className="type-card truncate">{nameOf(id)}</span>
              </button>
            ) : <span className="models-who" />}
            <CronRow setting={setting} row={FIRST_ROW + index} />
          </div>
        );
      })}
      {!finding && (paused.length > 0 || otherCrons > 0) && (
        <p className="models-foot type-small">
          {paused.length > 0 && (
            <WordButton aria-expanded={showsPaused} onClick={() => setShowsPaused((shown) => !shown)}>
              {showsPaused ? 'Hide paused' : `${paused.length} paused`}
            </WordButton>
          )}
          {otherCrons > 0 && <span>{otherCrons} more {otherCrons === 1 ? 'runs' : 'run'} no agent and {otherCrons === 1 ? 'has' : 'have'} no model.</span>}
        </p>
      )}
    </section>
  );
});
