import { Pane } from '@/components/ui/Pane';
import type { PaneState } from '@/lib/paneState';
import { isFailedCronStatus } from '@/features/workspace/cronStatus';
import { useBoard } from './board';
import { EffortBars } from './EffortBars';
import { carried, effective, effortModel, modelName, type Setting } from './settings';

/** A pane for one place: the operator's light while it is picked or drafted, else its own state in its agent's colour. */
export function PlacePane({ setting, plain = false }: { setting: Setting; plain?: boolean }) {
  const { drafts, picked, hueOf, isLive } = useBoard();
  const held = !plain && (picked.has(setting.key) || drafts.has(setting.key));
  const failed = setting.cron?.enabled && isFailedCronStatus(setting.cron.lastStatus ?? undefined);
  const state: PaneState = held ? 'operator' : isLive(setting) ? 'live' : failed ? 'error' : 'off';
  return <Pane size="sm" state={state} hue={setting.agentId === null || plain ? undefined : hueOf(setting.agentId)} />;
}

/** A place's model and effort as text: dim where it follows, in the operator's colour where a drafted default carries it along. */
export function PlaceValues({ setting }: { setting: Setting }) {
  const { board, drafts } = useBoard();
  const { key } = setting;
  const { model, effort, modelFrom, effortFrom } = effective(board, key, drafts);
  const moves = carried(board, key, drafts);
  const isSub = setting.kind === 'sub';
  const effortText = effort ?? (model === null ? null : isSub ? 'chat’s effort' : 'its own effort');
  return (
    <>
      <span className="models-model" data-follows={modelFrom !== key} data-moves={moves.model}>
        {model === null ? (isSub ? 'Same as the chat' : 'No model') : modelName(board, model)}
      </span>
      {effortText && (
        <span className="models-effort" data-follows={effortFrom !== key} data-moves={moves.effort}>
          {effort && <EffortBars effort={effort} levels={effortModel(board, key, drafts)?.levels} />}
          {effortText}
        </span>
      )}
    </>
  );
}
