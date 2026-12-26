/**
 * A file as a page to read: its name, what it says first in the heading face, and its parts with their headings in
 * the margin. Edit stands in the bar and under every heading, and opens the editor at that place.
 */

import { lazy, Suspense, useLayoutEffect, useMemo, useRef, type KeyboardEvent, type ReactNode } from 'react';
import { Pencil } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Lamp } from '@/components/ui/Lamp';
import { ToolButton } from '@/components/ui/ToolButton';
import { WordButton } from '@/components/ui/WordButton';
import { PanelBack, PanelBar, PanelBarEnd, PanelLead, PanelPart, PanelScroll, PanelTitle } from '../panel/PanelParts';
import { useChanges, usePanel, usePanelLoad } from '../panel/panelContext';
import { useTextDraft } from '../editor';
import type { useWorkspaceFile } from '../hooks/useWorkspaceFile';
import { configDraftKind, type ConfigFile } from '../tabs/configFiles';
import { readFilePage, readPathLinks } from './filePage';
import { loadMarkdown } from './loadMarkdown';

const MarkdownRenderer = lazy(loadMarkdown);

interface FilePageProps {
  file: ConfigFile;
  agent: { id: string; name: string };
  /** The agent's name, where it is not the one whose chat is open. */
  whose?: string;
  /** The file as it was read. Null while that is another one's. */
  state: ReturnType<typeof useWorkspaceFile> | null;
  onBack: () => void;
  onRetry: () => void;
  /** Opens the editor, at a place in the file. */
  onEdit: (at?: number) => void;
  onCreate: () => void;
  creating: boolean;
  /** Somebody comes back from the editor: the Edit they had pressed, or null for the one in the bar. */
  cameFrom: number | null | undefined;
  onOpenPath?: (path: string, basePath?: string) => void | Promise<void>;
}

export function FilePage({ file, agent, whose, state, onBack, onRetry, onEdit, onCreate, creating, cameFrom, onOpenPath }: FilePageProps) {
  const { wide } = usePanel();
  const changing = useChanges();
  const root = useRef<HTMLDivElement>(null);
  const unsaved = useTextDraft(configDraftKind(file.key), agent.id) !== null;
  const content = state?.content ?? null;
  const missing = state?.missing === true;
  const absent = Boolean(state?.unsupported || state?.unavailable);
  const load = usePanelLoad({
    words: { loading: `Loading ${file.name}`, failed: `${file.name} did not load`, absent: `${file.name} is not available here`, them: 'it' },
    offered: !absent,
    known: content !== null || missing,
    error: state?.readFailed ? state.error ?? '' : null,
    retry: onRetry,
  });
  const locked = Boolean(state?.readOnly || state?.writeUnavailable);
  const canEdit = content !== null && !locked && !absent;
  // What is shown may be an old copy while its newer one could not be read
  const editing = state?.readFailed ? { 'aria-disabled': true as const } : {};

  const backAt = useRef(cameFrom);
  useLayoutEffect(() => {
    const at = backAt.current;
    if (at === undefined || !load.readable) return;
    backAt.current = undefined;
    const edits = root.current?.querySelectorAll<HTMLElement>('[data-edit]') ?? [];
    (Array.from(edits).find((edit) => edit.dataset.edit === String(at)) ?? edits[0])?.focus();
  }, [load.readable]);

  const editHere = (at: number, part: string): ReactNode => canEdit && (
    <div className="config-tools">
      <WordButton data-edit={at} {...editing} aria-label={`Edit ${part}`} onClick={() => onEdit(at)}>Edit</WordButton>
    </div>
  );
  const onKeyDown = (event: KeyboardEvent) => {
    if (wide || event.key !== 'Escape' || event.defaultPrevented) return;
    event.preventDefault();
    event.stopPropagation();
    onBack();
  };

  return (
    <div className="config-page" ref={root} data-owns-escape={wide ? undefined : ''} onKeyDown={onKeyDown}>
      <PanelBar>
        <PanelBack onClick={onBack}>Config</PanelBack>
        <span className="type-mono config-file text-foreground">{whose ? `${whose}'s ${file.name}` : file.name}</span>
        <PanelBarEnd>
          {canEdit && <ToolButton icon={Pencil} label="Edit" word data-edit="null" {...editing} onClick={() => onEdit()} />}
        </PanelBarEnd>
      </PanelBar>
      <PanelScroll>
        {(load.state !== 'ready' || load.staleReason) && <PanelLead load={load} />}
        {load.readable && (missing ? (
          <>
            <PanelTitle title={file.name} note={file.about(agent.name)} />
            {unsaved && <UnsavedStrip words="What you typed is still here, and there is no such file any more." onGoOn={() => onEdit()} />}
            {!unsaved && (
              <div className="config-none">
                <p className="type-title">{file.name} does not exist yet</p>
                <p className="type-text">{file.key === 'heartbeat'
                  ? `${agent.name} can check on things by itself now and then. This file says what to look at.`
                  : 'Nerve can start one for you to fill in.'}</p>
                <Button variant="main" {...changing} busy={creating} onClick={onCreate}>Create it</Button>
              </div>
            )}
          </>
        ) : (
          <FileText
            file={file}
            agent={agent}
            text={content ?? ''}
            editHere={editHere}
            onOpenPath={onOpenPath}
            strip={(
              <>
                {locked && (
                  <p className="config-locked type-text">
                    <strong>This file can only be read here.</strong> The gateway you are connected to takes no changes to it.
                  </p>
                )}
                {unsaved && <UnsavedStrip words="This is the saved version." onGoOn={() => onEdit()} />}
              </>
            )}
          />
        ))}
        <div className="config-end" />
      </PanelScroll>
    </div>
  );
}

/** Says that somebody typed here and did not save. */
function UnsavedStrip({ words, onGoOn }: { words: string; onGoOn: () => void }) {
  return (
    <div className="config-strip">
      <Lamp state="live" />
      <p><strong>You have unsaved changes here.</strong> {words}</p>
      <Button size="row" onClick={onGoOn}>Go on editing</Button>
    </div>
  );
}

interface FileTextProps {
  file: ConfigFile;
  agent: { id: string; name: string };
  text: string;
  /** What stands between the title and the text. */
  strip: ReactNode;
  editHere: (at: number, part: string) => ReactNode;
  onOpenPath?: FilePageProps['onOpenPath'];
}

function FileText({ file, agent, text, strip, editHere, onOpenPath }: FileTextProps) {
  const json = file.name.endsWith('.json');
  const links = useMemo(() => (json ? readPathLinks(text) : null), [json, text]);
  const page = useMemo(() => (json ? null : readFilePage(text)), [json, text]);
  const markdown = (content: string) => (
    <Suspense fallback={<p className="whitespace-pre-wrap">{content}</p>}>
      <MarkdownRenderer
        content={content}
        currentDocumentPath={file.name}
        workspaceAgentId={agent.id}
        onOpenWorkspacePath={onOpenPath && ((path, basePath) => onOpenPath(path, basePath ?? file.name))}
      />
    </Suspense>
  );
  return (
    <>
      <PanelTitle title={json ? 'Links in the chat' : page?.title ?? file.name} note={file.about(agent.name)} />
      {strip}
      {page && page.frontMatter !== '' && (
        <PanelPart className="config-read" name="Front matter"><pre className="config-raw" tabIndex={0}>{page.frontMatter}</pre></PanelPart>
      )}
      {page?.parts.map((part) => (
        <PanelPart
          key={part.start}
          className="config-read"
          data-lead={part.title === null ? '' : undefined}
          aria-label={part.title === null ? 'At the top' : undefined}
          name={part.title}
          margin={editHere(part.start, part.title ?? 'the top')}
        >
          {part.lead !== '' && <div className="config-lead">{markdown(part.lead)}</div>}
          {part.body !== '' && <div className="config-text">{markdown(part.body)}</div>}
        </PanelPart>
      ))}
      {page?.parts.length === 0 && page.frontMatter === '' && (
        <PanelPart className="config-read" aria-label="At the top" margin={editHere(0, 'the top')}><p className="type-text text-muted-foreground">Nothing is written here yet.</p></PanelPart>
      )}
      {links && (
        <>
          <PanelPart className="config-read" name="Always linked" margin={editHere(links.prefixes.start, 'Always linked')}>
            {links.prefixes.paths.length === 0 ? <p className="type-text text-muted-foreground">None yet.</p> : (
              <ul className="config-paths">{links.prefixes.paths.map((path, i) => <li key={i} className="type-reading"><code>{path}</code></li>)}</ul>
            )}
          </PanelPart>
          <PanelPart className="config-read" name="Short forms" margin={editHere(links.aliases.start, 'Short forms')}>
            {links.aliases.pairs.length === 0 ? <p className="type-text text-muted-foreground">None yet.</p> : (
              <dl className="config-pairs">
                {links.aliases.pairs.map(([short, path]) => <div key={short}><dt>{short}</dt><dd>{path}</dd></div>)}
              </dl>
            )}
          </PanelPart>
        </>
      )}
      {json && !links && (
        <PanelPart className="config-read" aria-label="Its text" margin={editHere(0, 'the text')}>
          <p className="type-small config-odd">This does not read as a list of links, so the chat uses its own. Here is the text as it is.</p>
          <pre className="config-raw" tabIndex={0}>{text}</pre>
        </PanelPart>
      )}
    </>
  );
}
