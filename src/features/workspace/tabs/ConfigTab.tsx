/**
 * The Config tab: an index of the files that make an agent who it is, each file as a page to read, the
 * editor, and the page of skills.
 *
 * It decides whose files show, reads the file of the open page, and notices when that file changes. What
 * somebody typed is kept by `editor/textDrafts.ts`, per agent and per file, so nothing here has to ask
 * before another file, agent, chat or tab opens.
 */

import '../config/config.css';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { FileTreeChangeEvent } from '@/features/file-browser';
import { useAgentAtWork } from '@/features/sessions/useAgentAtWork';
import { useAgents, useAgentsKnown } from '@/features/sessions/useAgents';
import { forgetGatewayRouteAnswer, useGatewayLacks, useGatewayRouteUnsupported, workspaceFilesRouteKey } from '@/lib/gatewayMethods';
import { ConfigEditor } from '../config/ConfigEditor';
import { ConfigIndex } from '../config/ConfigIndex';
import { FilePage } from '../config/FilePage';
import { preloadMarkdown } from '../config/loadMarkdown';
import { newFileText } from '../config/newFile';
import { SkillsPage } from '../config/SkillsPage';
import { preloadEditor } from '../editor';
import { useSkills } from '../hooks/useSkills';
import { useWorkspaceFile, workspaceFileOwner, type FileChange } from '../hooks/useWorkspaceFile';
import { useWorkspaceFiles } from '../hooks/useWorkspaceFiles';
import { loadReason } from '../panel/loadReason';
import { usePanel, usePanelLoad, usePanelPage } from '../panel/panelContext';
import { PANEL_WORDS } from '../panel/panelLoad';
import { PanelPages } from '../panel/PanelPages';
import { CONFIG_FILES, configFile, configPageId, readConfigPage, type ConfigFile } from './configFiles';

const NO_FILE_CHANGES: FileTreeChangeEvent[] = [];

export interface ConfigTabProps {
  /** The agent whose chat is open. Its files show, until somebody picks another key or has a page open. */
  agentId: string;
  /** Recent file.changed events of every agent, oldest first. */
  fileChanges?: FileTreeChangeEvent[];
  /** A new number each time events may have been missed. */
  resync?: number;
  /** Opens a path that a file names, in the workspace of `agentId`. */
  onOpenPath?: (path: string, basePath?: string) => void | Promise<void>;
}

export function ConfigTab({ agentId: chatAgentId, fileChanges = NO_FILE_CHANGES, resync = 0, onOpenPath }: ConfigTabProps) {
  const { active, tell } = usePanel();
  const agents = useAgents();
  const [picked, setPicked] = useState<string | null>(null);
  const home = picked ?? chatAgentId;
  const page = usePanelPage(home ? configPageId({ kind: 'file', key: 'soul', agentId: home }) : null);
  const view = readConfigPage(page.shown);
  // An open page stays the agent's it was opened for, also when another chat opens
  const who = view?.agentId ?? home;
  const agent = useMemo(() => ({ id: who, name: agents.find((known) => known.id === who)?.name ?? who }), [agents, who]);
  /** Whose page it is, for a reader beside another agent's chat. */
  const whose = who === chatAgentId ? undefined : agent.name;
  const working = useAgentAtWork(who);

  // ── A page that names nothing there is any more ──
  const { id: openId, open: openPage, close: closePage } = page;
  const allKnown = useAgentsKnown();
  const nobody = allKnown && who !== chatAgentId && !agents.some((known) => known.id === who);
  const lost = openId !== null && (readConfigPage(openId) === null || nobody);
  useEffect(() => {
    if (lost) closePage();
  }, [lost, closePage]);

  // Somebody who opens the tab again asks again, also after "not available": the files may be readable by now,
  // or an OpenClaw CLI may be on this host. What the tab reads on its own keeps the answer of this connection.
  const skills = useSkills(who, { active });
  const { unavailable: noSkills, refresh: askForSkills } = skills;
  const wasActive = useRef(active);
  useEffect(() => {
    const opened = active && !wasActive.current;
    wasActive.current = active;
    if (!opened) return;
    forgetGatewayRouteAnswer(workspaceFilesRouteKey(who));
    if (noSkills) void askForSkills();
  }, [active, askForSkills, noSkills, who]);

  // ── The file of the open page ──
  const file = useWorkspaceFile(who);
  const { load: readFile, save: saveFile, isLoading } = file;
  const fileKey = view && view.kind !== 'skills' ? view.key : null;
  const owner = fileKey === null ? null : workspaceFileOwner(who, fileKey);
  const state = owner !== null && file.owner === owner ? file : null;

  // Every event is handled once. One for the file of the page is remembered until it can be read: a request may be
  // on its way, or another tab in view. A page that opens reads its file anyway.
  const seen = useRef({ sequence: fileChanges.at(-1)?.sequence ?? 0, resync });
  const waiting = useRef<{ owner: string; cause?: FileChange } | null>(null);
  const readFor = useRef<string | null>(null);
  useEffect(() => {
    const fresh = fileChanges.filter((change) => change.sequence > seen.current.sequence);
    if (fresh.length > 0) seen.current.sequence = fresh[fresh.length - 1].sequence;
    const name = fileKey === null ? null : configFile(fileKey)?.name;
    const last = fresh.filter((change) => change.agentId === who && change.path === name).at(-1);
    // Who changed it is known only as far as this: it is the agent's own file, and the agent works
    if (last && owner !== null) waiting.current = { owner, cause: { at: last.ts ?? null, by: working ? agent.name : null } };
    if (seen.current.resync !== resync) {
      seen.current.resync = resync;
      if (owner !== null) waiting.current ??= { owner };
    }

    if (!active || fileKey === null) {
      readFor.current = null;
      return;
    }
    const forThis = waiting.current?.owner === owner ? waiting.current : null;
    if (readFor.current === owner && (!forThis || isLoading)) return;
    readFor.current = owner;
    waiting.current = null;
    void readFile(fileKey, forThis?.cause);
  }, [active, agent.name, fileChanges, fileKey, isLoading, owner, readFile, resync, who, working]);
  useEffect(() => () => { readFor.current = null; }, []);

  // ── The index ──
  const configChange = useMemo(
    () => fileChanges.filter((change) => change.agentId === who && CONFIG_FILES.some((known) => known.name === change.path)).at(-1)?.sequence ?? 0,
    [fileChanges, who],
  );
  const listing = useWorkspaceFiles(who, { active, changes: `${configChange}:${resync}` });
  const { note } = listing;
  const cannotRead = useGatewayLacks('agents.files.get');
  const refused = useGatewayRouteUnsupported(workspaceFilesRouteKey(who));
  const load = usePanelLoad({
    words: PANEL_WORDS.config(agent.name || 'The agent'),
    offered: !(refused || (listing.remote && cannotRead)),
    known: listing.known,
    error: listing.error,
    retry: () => void listing.read(),
  });
  // The page has read more recently than the index whether its file is there
  const there = state === null || state.isLoading ? null : state.exists && state.mtime !== null ? true : state.missing ? false : null;
  useEffect(() => {
    if (there !== null && fileKey !== null) note(fileKey, there);
  }, [there, fileKey, note]);

  useEffect(() => {
    if (!active) return;
    preloadMarkdown();
    preloadEditor();
  }, [active]);

  // ── Ways ──
  /** Where in the file Edit was pressed. It lasts for the page it leads to. */
  const [startAt, setStartAt] = useState<number | undefined>();
  /** The Edit that somebody comes back to from the editor: a place, or null for the one in the bar. */
  const [cameFrom, setCameFrom] = useState<number | null | undefined>();
  const openFile = useCallback((key: string) => openPage(configPageId({ kind: 'file', key, agentId: who })), [openPage, who]);
  const openEditor = useCallback((key: string, at?: number) => {
    setStartAt(at);
    openPage(configPageId({ kind: 'edit', key, agentId: who }));
  }, [openPage, who]);
  const leaveEditor = useCallback(() => {
    setCameFrom(startAt ?? null);
    if (fileKey !== null) openFile(fileKey);
  }, [fileKey, openFile, startAt]);
  const back = useCallback(() => {
    setCameFrom(undefined);
    closePage();
  }, [closePage]);
  const retry = useCallback(() => {
    if (fileKey !== null) void readFile(fileKey);
  }, [fileKey, readFile]);

  const [creating, setCreating] = useState<string | null>(null);
  const create = async (wanted: ConfigFile) => {
    if (creating) return;
    setCreating(wanted.key);
    const text = await newFileText(wanted, who);
    const result = await saveFile(wanted.key, text, { isNew: true });
    setCreating(null);
    if (result === 'saved') {
      note(wanted.key, true);
      openEditor(wanted.key, text.length);
    } else if (result === 'changed') {
      note(wanted.key, true);
      openFile(wanted.key);
      tell({ text: `${wanted.name} was created in the meantime. This is it.` });
    } else if (result === 'unavailable') {
      tell({ text: 'The gateway you are connected to takes no changes to files. Nothing was created.' });
    } else if (result !== 'stale') {
      tell({ text: `${wanted.name} was not created. ${loadReason(result.error)}` });
    }
  };

  const pick = (id: string) => {
    setPicked(id === chatAgentId ? null : id);
    // Beside the index the page goes along: the same file of the other agent
    if (openId !== null) openPage(configPageId(fileKey === null ? { kind: 'skills', agentId: id } : { kind: 'file', key: fileKey, agentId: id }));
  };

  return (
    <PanelPages
      page={page}
      list={(
        <ConfigIndex
          agent={agent}
          agents={agents}
          onPick={pick}
          load={load}
          files={listing.files}
          skills={skills}
          page={page}
          creating={creating}
          onCreate={(wanted) => void create(wanted)}
          shown={page.shown}
        />
      )}
    >
      {(id) => {
        const shown = readConfigPage(id);
        if (!shown) return null;
        if (shown.kind === 'skills') return <SkillsPage agentName={agent.name} whose={whose} skills={skills} onBack={back} />;
        const wanted = configFile(shown.key);
        if (!wanted) return null;
        if (shown.kind === 'edit') {
          return (
            <ConfigEditor
              file={wanted}
              agentId={who}
              whose={whose}
              state={state}
              save={saveFile}
              startAt={startAt}
              onRetry={retry}
              onBack={leaveEditor}
            />
          );
        }
        return (
          <FilePage
            file={wanted}
            agent={agent}
            whose={whose}
            state={state}
            onBack={back}
            onRetry={retry}
            onEdit={(at) => openEditor(wanted.key, at)}
            onCreate={() => void create(wanted)}
            creating={creating === wanted.key}
            cameFrom={cameFrom}
            onOpenPath={who === chatAgentId ? onOpenPath : undefined}
          />
        );
      }}
    </PanelPages>
  );
}
