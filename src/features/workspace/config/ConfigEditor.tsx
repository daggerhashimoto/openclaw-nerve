import { useEffect, useState } from 'react';
import { WordButton } from '@/components/ui/WordButton';
import { EditorPage, placeIn, useTextEdit, type WriteResult } from '../editor';
import type { useWorkspaceFile } from '../hooks/useWorkspaceFile';
import { loadReason } from '../panel/loadReason';
import { configDraftKind, type ConfigFile } from '../tabs/configFiles';

interface ConfigEditorProps {
  file: ConfigFile;
  agentId: string;
  /** Whose file it is, where that is not the agent whose chat is open. */
  whose?: string;
  /** The file as it was read. Null while that is another one's. */
  state: ReturnType<typeof useWorkspaceFile> | null;
  /** Writes it, also while `state` is not this file's yet. */
  save: ReturnType<typeof useWorkspaceFile>['save'];
  /** Where in the file somebody pressed Edit. */
  startAt?: number;
  onRetry: () => void;
  onBack: () => void;
}

/** The editor of one of an agent's files. */
export function ConfigEditor({ file, agentId, whose, state, save, startAt, onRetry, onBack }: ConfigEditorProps) {
  const content = state?.content ?? null;
  const gone = state?.missing === true;
  const now = gone ? '' : content;
  const kind = configDraftKind(file.key);

  const edit = useTextEdit({
    kind, agentId, now, json: file.name.endsWith('.json'),
    write: async (text, madeFrom, onWritten): Promise<WriteResult> => {
      const result = await save(file.key, text, { madeFrom, onWritten });
      if (result === 'unavailable') return { result: 'failed', reason: 'The gateway you are connected to takes no changes to it.' };
      return typeof result === 'string' ? { result } : { result: 'failed', reason: loadReason(result.error) };
    },
  });

  // The heading that was pressed is somewhere else in a text that was typed in since
  const [cursor] = useState(() => (startAt === undefined || content === null || edit.text === null ? startAt : placeIn(content, edit.text, startAt)));

  // Nothing there and nothing typed: the page says so, and offers to create it
  const nothing = gone && !edit.dirty;
  useEffect(() => {
    if (nothing) onBack();
  }, [nothing, onBack]);

  let refusal: React.ReactNode = null;
  if (state?.unsupported || state?.unavailable) {
    refusal = `The gateway you are connected to does not offer ${file.name}. Your text is kept here.`;
  } else if (state?.readOnly || state?.writeUnavailable) {
    refusal = `The gateway you are connected to takes no changes to ${file.name}. Your text is kept here.`;
  } else if (state?.readFailed && content === null) {
    refusal = (
      <>
        {file.name} could not be read, so nothing can be saved over it. {loadReason(state.error)}{' '}
        <WordButton onClick={onRetry}>Retry</WordButton>
      </>
    );
  }

  return (
    <EditorPage
      edit={edit}
      back={file.name}
      onBack={onBack}
      label={`Text of ${file.name}`}
      place={whose}
      startAt={cursor}
      refusal={refusal}
      changed={state?.changed}
      gone={gone}
    />
  );
}
