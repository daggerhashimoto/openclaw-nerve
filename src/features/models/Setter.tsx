import { X } from 'lucide-react';
import { AgentKey } from '@/components/ui/AgentKey';
import { ToolButton } from '@/components/ui/ToolButton';
import { WordButton } from '@/components/ui/WordButton';
import { cn } from '@/lib/utils';
import { useBoard, type PickedAs } from './board';
import { ModelPicker } from './ModelList';
import {
  effective, effortHeight, effortModel, EVERYONE_MAIN, EVERYONE_SUB, followerCount, followsWords, isActive, modelName, ownerWords, settingKey, settingWords,
  type MovedEffort, type Setting,
} from './settings';
import type { ModelChoice } from './types';

interface SetterProps {
  settings: readonly Setting[];
  as: PickedAs | null;
  /** The effort the last pick had to change, to say so. */
  moved: MovedEffort | null;
  saving: boolean;
  onPick: (keys: readonly string[], pick: Partial<ModelChoice>) => void;
  onClose: () => void;
  onOpenChat: (sessionKey: string) => void;
  onOpenCron: (cronId: string) => void;
}

/** The value all of them share, or null. */
function shared<T>(values: readonly T[]): T | null {
  return values.every((value) => value === values[0]) ? values[0] ?? null : null;
}

/** Pick an effort and a model for whatever is selected. Nothing is written before Save. */
export function Setter({ settings, as, moved, saving, onPick, onClose, onOpenChat, onOpenCron }: SetterProps) {
  const { board, drafts, nameOf, lettersOf, isLive, pick } = useBoard();
  const keys = settings.map(({ key }) => key);
  const one = settings.length === 1 ? settings[0] : null;
  const runs = settings.map(({ key }) => effective(board, key, drafts));
  const model = shared(runs.map((run) => run.model));
  const effort = shared(runs.map((run) => run.effort));
  const levels = [...new Set(settings.flatMap(({ key }) => effortModel(board, key, drafts)?.levels ?? []))]
    .sort((a, b) => effortHeight(a) - effortHeight(b));
  const isDrafted = keys.some((key) => drafts.has(key));

  const agentId = as ? as.agentId : one?.agentId;
  const who = as?.who ?? (one ? ownerWords(one, nameOf) : 'Several');
  const what = as?.what ?? (one ? settingWords(one, nameOf) : `${settings.length} settings`);

  // Everyone's default has nothing above it to follow.
  const canFollow = settings.filter(({ key }) => key !== EVERYONE_MAIN);
  const follows = canFollow.every(({ key }) => {
    const { modelFrom, effortFrom } = effective(board, key, drafts);
    return modelFrom !== key && effortFrom !== key;
  });
  const crons = one?.kind === 'cron'
    ? [...board.settings.values()].filter((setting) => setting.kind === 'cron' && setting.agentId === one.agentId && isActive(setting)).map(({ key }) => key)
    : [];

  const note = () => {
    if (moved) {
      const name = modelName(board, moved.model);
      return moved.to === null ? `${name} has no effort to set.` : `${name} has no ${moved.from}, so effort is now ${moved.to}.`;
    }
    if (!one) return `What you pick applies to all ${settings.length}.`;
    return [purpose(one, who, isLive(one)), followsWords(board, one.key, drafts, nameOf), reach(followerCount(board, one.key, drafts))]
      .filter(Boolean).join(' ');
  };
  const chatKey = one && one.kind !== 'cron' && one.agentId !== null
    ? board.settings.get(settingKey('chat', one.agentId))?.chatKey
    : undefined;

  return (
    <section className="models-setter" data-drafted={isDrafted} data-follows={follows && canFollow.length > 0} aria-label={`${who}, ${what}`}>
      <div className="models-setter-head">
        {agentId && <AgentKey name={who} letters={lettersOf(agentId)} agentId={agentId} decorative />}
        <h3 className="flex min-w-0 flex-1 items-baseline gap-[0.5333rem]">
          <span className={cn('truncate', as?.isModel ? 'type-reading text-heading' : 'type-title')}>{who}</span>
          <span className="type-small truncate">{what}</span>
        </h3>
        <ToolButton icon={X} label="Close" title="Close (Esc)" onClick={onClose} />
      </div>
      <p className={cn('models-note type-small', moved && 'text-live-text')} role={moved ? 'status' : undefined}>{note()}</p>
      <fieldset className="contents" disabled={saving}>
        {levels.length > 0 ? (
          <div className="models-steps" role="radiogroup" aria-label="Effort">
            {levels.map((level) => (
              <label key={level} className="models-step" data-up={effort !== null && effortHeight(level) > 0 && effortHeight(level) <= effortHeight(effort)}>
                <input type="radio" name="models-effort" className="sr-only" checked={level === effort} onChange={() => onPick(keys, { effort: level })} />
                <span className="models-stack" aria-hidden="true">
                  {Array.from({ length: effortHeight(level) }, (_, index) => <i key={index} />)}
                </span>
                <span className="models-step-word">{level === 'persistent' ? 'persist' : level}</span>
              </label>
            ))}
          </div>
        ) : (
          <p className="models-note models-no-steps type-small">{model !== null && board.models.has(model) ? 'This model has no effort to set.' : 'Pick a model to set its effort.'}</p>
        )}
        <div className="models-acts type-small">
          {canFollow.length > 0 && !follows && (
            <WordButton onClick={() => onPick(canFollow.map(({ key }) => key), { model: null, effort: null })}>
              {followAction(one, nameOf, everyonesSubIsSet(effective(board, EVERYONE_SUB, drafts)))}
            </WordButton>
          )}
          {chatKey && <WordButton onClick={() => onOpenChat(chatKey)}>Open chat</WordButton>}
          {one?.cron && <WordButton onClick={() => onOpenCron(one.cron!.id)}>Open cron</WordButton>}
          {one?.agentId && crons.length > 1 && (
            <WordButton onClick={() => pick(crons, { who, what: `${crons.length} crons`, agentId: one.agentId ?? undefined })}>
              Select all {crons.length} of {who}’s crons
            </WordButton>
          )}
        </div>
        <ModelPicker settings={settings} model={model} onPick={(ref) => onPick(keys, { model: ref })} />
      </fieldset>
    </section>
  );
}

const everyonesSubIsSet = ({ model, effort }: { model: string | null; effort: string | null }) => model !== null || effort !== null;

/** When a change to this place shows, in words. */
function purpose(setting: Setting, who: string, live: boolean): string {
  if (setting.key === EVERYONE_MAIN) return 'For every agent and cron that sets nothing itself.';
  if (setting.key === EVERYONE_SUB) return 'For the subagents of every agent that sets nothing itself.';
  switch (setting.kind) {
    case 'main': return `For ${who}’s new chats.`;
    case 'chat': return live ? `${who} is working. The switch waits for a safe point in this run.` : `The chat you have with ${who}. Applies from the next reply.`;
    case 'sub': return `For subagents ${who} starts from now on.`;
    case 'cron': return isActive(setting) ? 'Applies from its next run.' : 'Paused. Applies when it runs again.';
  }
}

function reach(count: number): string | null {
  if (count === 0) return null;
  return count === 1 ? 'One setting follows it.' : `${count} settings follow it.`;
}

function followAction(one: Setting | null, nameOf: (id: string) => string, subIsSet: boolean): string {
  if (!one) return 'Follow their defaults';
  const who = one.agentId === null ? null : nameOf(one.agentId);
  switch (one.kind) {
    case 'chat': return `Follow ${who}’s default`;
    case 'cron': return `Follow ${who}’s settings`;
    case 'sub': return who && subIsSet ? 'Follow everyone’s subagents' : 'Use the chat’s';
    case 'main': return 'Follow everyone’s default';
  }
}
