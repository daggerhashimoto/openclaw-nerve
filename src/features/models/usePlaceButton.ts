import { isFailedCronStatus } from '@/features/workspace/cronStatus';
import { useBoard } from './board';
import { carried, effective, modelHarness, modelName, ownerWords, runsOnWords, settingWords, type Setting } from './settings';

/** What every place's button says and does, whichever table it stands in. */
export function usePlaceButton(setting: Setting) {
  const { board, drafts, picked, hot, nameOf, pick, setHot } = useBoard();
  const { key } = setting;
  const { model, modelFrom, effortFrom } = effective(board, key, drafts);
  const harness = model && (modelHarness(board, model) ?? '');
  const known = model === null || board.models.has(model);
  const moves = carried(board, key, drafts);
  const { cron } = setting;
  return {
    type: 'button' as const,
    'data-setting': key,
    'data-picked': picked.has(key),
    'data-drafted': drafts.has(key),
    'data-hot': hot.has(key),
    'aria-pressed': picked.has(key),
    'aria-label': [
      `${ownerWords(setting, nameOf)}, ${settingWords(setting, nameOf)}: ${runsOnWords(board, key, drafts)}`,
      modelFrom !== key && effortFrom !== key ? 'follows a default' : null,
      moves.model || moves.effort ? 'changes with its default, not saved' : null,
      cron && !cron.enabled ? 'paused' : null,
      cron?.enabled && isFailedCronStatus(cron.lastStatus ?? undefined) ? 'last run failed' : null,
      drafts.has(key) ? 'not saved' : null,
    ].filter(Boolean).join(', '),
    title: model === null ? undefined : `${modelName(board, model)}, ${known ? harness : 'not in the catalog'}`,
    onClick: (event: React.MouseEvent) => pick([key], null, event.metaKey || event.ctrlKey || event.shiftKey),
    onPointerEnter: () => setHot([key]),
    onPointerLeave: () => setHot([]),
  };
}
