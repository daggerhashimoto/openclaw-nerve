import { Lamp } from '@/components/ui/Lamp';
import type { PaneState } from '@/lib/paneState';
import { isFailedCronStatus } from '@/features/workspace/cronStatus';
import { useBoard } from './board';
import { EffortBars } from './EffortBars';
import { carried, effective, effortModel, modelName, type Setting } from './settings';

/** The lamp of one place: orange while its change waits to be saved, else what its chat or cron does. */
export function PlaceLamp({ setting, plain = false }: { setting: Setting; plain?: boolean }) {
  const { drafts, isLive } = useBoard();
  const failed = setting.cron?.enabled && isFailedCronStatus(setting.cron.lastStatus ?? undefined);
  const state: PaneState = !plain && drafts.has(setting.key) ? 'operator' : isLive(setting) ? 'live' : failed ? 'error' : 'off';
  return <Lamp state={state} />;
}

/** A place's model and effort as text: grey where it follows, blue where it changes: by itself, or carried along by a default. */
export function PlaceValues({ setting }: { setting: Setting }) {
  const { board, drafts } = useBoard();
  const { key } = setting;
  const { model, effort, modelFrom, effortFrom } = effective(board, key, drafts);
  const moves = carried(board, key, drafts);
  const isSub = setting.kind === 'sub';
  const effortText = effort ?? (model === null ? null : isSub ? 'the chat’s effort' : 'its own effort');
  return (
    <>
      <span className="models-model type-mono" data-follows={modelFrom !== key} data-moves={moves.model}>
        {model === null ? (isSub ? 'Same as the chat' : 'No model') : modelName(board, model)}
      </span>
      {effortText && (
        <span className="models-effort type-small" data-follows={effortFrom !== key} data-moves={moves.effort}>
          {effort && <EffortBars effort={effort} levels={effortModel(board, key, drafts)?.levels} />}
          {effortText}
        </span>
      )}
    </>
  );
}
