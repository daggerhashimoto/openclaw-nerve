import { useEffect, useState } from 'react';
import { X } from 'lucide-react';
import { Pane } from '@/components/ui/Pane';
import { useBoard } from './board';
import { PlacePane } from './places';
import { carried, isActive, ownerWords, runsOnWords, settingWords } from './settings';
import type { Failure, ModelsState } from './store';

interface SaveBarProps {
  state: Pick<ModelsState, 'saving' | 'failures' | 'receipt'>;
  onSave: () => void;
  onDiscard: (key?: string) => void;
  onUndo: () => void;
  onDismiss: () => void;
}

const isApple = () => /Mac|iPhone|iPad/u.test(navigator.platform || navigator.userAgent || '');
const changes = (count: number) => (count === 1 ? '1 change' : `${count} changes`);

/** The changes nobody saved yet, where Send stands in a chat; after a save, what was saved and the way back. */
export function SaveBar({ state: { saving, failures, receipt }, onSave, onDiscard, onUndo, onDismiss }: SaveBarProps) {
  const { board, drafts, nameOf } = useBoard();
  const [reviewing, setReviewing] = useState(false);
  const count = drafts.size;

  useEffect(() => {
    if (!receipt) return;
    const seconds = receipt.notes.length > 0 ? 20 : Math.min(20, 6 + 2 * receipt.count);
    const timer = setTimeout(onDismiss, seconds * 1000);
    return () => clearTimeout(timer);
  }, [receipt, onDismiss]);

  const undoButton = receipt?.undo && <button type="button" className="models-text" onClick={onUndo}>Undo</button>;
  if (count === 0) {
    if (!saving && !receipt) return null;
    const done = receipt?.undo ? (receipt.count === 1 ? 'Saved' : `Saved ${changes(receipt.count)}`) : receipt?.count ? 'Put back' : 'Not put back';
    return (
      <div className="models-bar" data-settled="true" role="status">
        <div className="models-bar-line">
          <span className="models-bar-words"><strong>{saving ? 'Saving…' : done}</strong>{receipt?.notes.map((note) => <span key={note}>{note}</span>)}</span>
          {undoButton}
        </div>
      </div>
    );
  }

  const [firstKey] = drafts.keys();
  const first = board.settings.get(firstKey);
  const along = [...board.settings.values()].filter((setting) => {
    const moves = carried(board, setting.key, drafts);
    return isActive(setting) && (moves.model || moves.effort);
  }).length;
  const failed = [...failures].filter(([key]) => drafts.has(key));
  const whyNot = (key: string, { code, error }: Failure) => (
    code === 'changed' && (!error || board.settings.has(key)) ? `Changed elsewhere to ${runsOnWords(board, key)}. Your change is still waiting.` : error
  );
  const nameOfPlace = (key: string) => {
    const setting = board.settings.get(key);
    return setting ? `${ownerWords(setting, nameOf)}, ${settingWords(setting, nameOf)}` : key;
  };
  /** One reason for all of them needs no names; otherwise the first is named and the rest counted. */
  const problem = () => {
    if (failed.length === 0) return null;
    const [[key, failure]] = failed;
    const isShared = failed.length === count && failed.every(([, other]) => other.code !== 'changed' && other.error === failure.error);
    if (isShared && count > 1) return whyNot(key, failure);
    return `${nameOfPlace(key)}: ${whyNot(key, failure)}${failed.length > 1 ? ` And ${failed.length - 1} more.` : ''}`;
  };
  const reason = problem();
  const about = reason ?? [
    count === 1 && first ? `${ownerWords(first, nameOf)}, ${settingWords(first, nameOf)}: ${runsOnWords(board, firstKey, drafts)}.` : null,
    along > 0 ? `${along} more ${along === 1 ? 'follows' : 'follow'}.` : null,
  ].filter(Boolean).join(' ');
  const showsReview = reviewing && count > 1;

  return (
    <div className="models-bar">
      {showsReview && (
        <ul className="models-review">
          {[...drafts.keys()].map((key) => {
            const setting = board.settings.get(key);
            return setting && (
              <li key={key}>
                <PlacePane setting={setting} />
                <span className="models-review-words">
                  {ownerWords(setting, nameOf)}, {settingWords(setting, nameOf)}
                  <span className="font-mono">{runsOnWords(board, key)} → <b>{runsOnWords(board, key, drafts)}</b></span>
                  {failures.has(key) && <span className="text-destructive">{whyNot(key, failures.get(key)!)}</span>}
                </span>
                <button type="button" className="shell-icon-button" disabled={saving} aria-label={`Drop the change to ${ownerWords(setting, nameOf)}, ${settingWords(setting, nameOf)}`} title="Drop this change" onClick={() => onDiscard(key)}>
                  <X size={14} aria-hidden="true" />
                </button>
              </li>
            );
          })}
        </ul>
      )}
      <div className="models-bar-line">
        <Pane state={reason ? 'error' : 'operator'} />
        <span className="models-bar-words" role="status">
          <strong>{saving ? 'Saving…' : count === 1 ? 'Not saved' : `${changes(count)} not saved`}</strong>
          {saving ? <span>The gateway can take a few seconds.</span> : about && <span className={reason ? 'text-destructive' : undefined}>{about}</span>}
          {/* The rest of a save that not everything came through of. */}
          {!saving && receipt && (
            <span className="models-bar-rest">
              {[
                receipt.count > 0 && `${receipt.count === 1 ? 'The other one is' : `The other ${receipt.count} are`} ${receipt.undo ? 'saved' : 'put back'}.`,
                ...receipt.notes,
              ].filter(Boolean).join(' ')} {undoButton}
            </span>
          )}
        </span>
        {count > 1 && <button type="button" className="models-text" aria-expanded={showsReview} onClick={() => setReviewing((shown) => !shown)}>{showsReview ? 'Hide' : 'Review'}</button>}
        <button type="button" className="models-text" disabled={saving} onClick={() => onDiscard()}>Discard</button>
        <kbd className="cockpit-kbd">{isApple() ? '⌘ ↵' : 'Ctrl ↵'}</kbd>
        <button type="button" className="models-save send-btn" disabled={saving} onClick={onSave}>
          {failed.some(([, { code }]) => code === 'changed') ? 'Save anyway' : reason ? 'Try again' : count === 1 ? 'Save' : `Save ${count}`}
        </button>
      </div>
    </div>
  );
}
