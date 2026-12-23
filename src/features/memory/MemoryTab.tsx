/**
 * The Memory tab: everything an agent remembers on one page, where any line can be changed in place. Five
 * weeks of daily notes on a strip, the day that is open, and the sections of MEMORY.md as the file has them.
 *
 * It decides whose notes show, what a search leaves, and where the page goes when something was written.
 * Reading and saving are `useMemories`, what happens to the open line is `useLineChanges`, the days are
 * `useOpenDay`, and a section as text is `NotesEditor`.
 */

import './memory.css';
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { ChevronLeft, ChevronRight, Plus } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { ToolButton } from '@/components/ui/ToolButton';
import { WordButton } from '@/components/ui/WordButton';
import { useAgents, useAgentsKnown } from '@/features/sessions/useAgents';
import { preloadEditor } from '@/features/workspace/editor';
import {
  AgentKeys, PANEL_WORDS, PanelBar, PanelLead, PanelPages, PanelPart, PanelScroll, PanelSearch, useChanges, usePanel, usePanelLoad, usePanelPage,
} from '@/features/workspace/panel';
import { useMinute } from '@/hooks/useMinute';
import { useGatewayLacks, useGatewayRouteUnsupported, useGatewayServesMemoryFiles } from '@/lib/gatewayMethods';
import { isStill } from '@/lib/motion';
import { dateOfNotes, groupDays, type DayNotes, type NotesDay } from './dailyNotes';
import { DayStrip } from './DayStrip';
import { addDays, dateAt, dayWords, mondayOf, WEEKS } from './dayStrip';
import { LinesContext, type LinesPage } from './linesContext';
import { preloadNotesMarkdown } from './loadNotesMarkdown';
import { newMemories, useNewMemory } from './memoryDrafts';
import { linesMention, notedToday } from './memoryWords';
import { NewMemoryForm, type SectionChoice } from './NewMemoryForm';
import { memoryRouteKey, type NotesFileName } from './notesApi';
import { sectionAddress } from './notesEdit';
import { NotesEditor } from './NotesEditor';
import { parseNotes, plainTitle, type NotesFile, type NotesLine, type NotesSection } from './notesFile';
import { FileParts, SectionPart } from './NotesParts';
import { placeOfLine, searchOf, showFile } from './notesView';
import { readTextPage, textPageId, textPlace } from './textPages';
import { useLineChanges, type Goal } from './useLineChanges';
import { useMemories } from './useMemories';
import { useOpenDay } from './useOpenDay';
import { usePickedMemory } from './usePickedMemory';

/** The page beside the list in a wide panel: every day. */
const DAYS = 'days';
const NO_WORDS: readonly string[] = [];

const STARTERS = [
  { name: 'Team', about: 'Who does what, and when you meet.' },
  { name: 'Preferences', about: 'How you like answers, charts and numbers.' },
  { name: 'Decisions', about: 'What is settled, so nobody asks again.' },
];

export interface MemoryTabProps {
  /** The agent whose chat is open. Its notes show, until somebody picks another key. */
  agentId: string;
  /** Opens a path that a note names, in the workspace of `agentId`. */
  onOpenPath?: (path: string, basePath?: string) => void | Promise<void>;
}

interface LineOnPage {
  file: NotesFileName;
  notes: NotesFile;
  section: NotesSection;
  line: NotesLine;
}

/** How many notes a day shows on its cell. An entry with nothing under its title is one as well. */
const weightOf = (day: NotesDay) => day.lines || (day.files.some(({ notes }) => notes.sections.some(({ title }) => title !== null)) ? 1 : 0);

const allIn = (root: HTMLElement | null, selector: string) => Array.from(root?.querySelectorAll<HTMLElement>(selector) ?? []);

export function MemoryTab({ agentId: chatAgentId, onOpenPath }: MemoryTabProps) {
  const { active, wide } = usePanel();
  const changes = useChanges();
  const agents = useAgents();
  const time = useMinute();
  const today = dateAt(time);
  const thisWeek = mondayOf(today);
  const firstWeek = addDays(thisWeek, -7 * (WEEKS - 1));

  // ── Whose notes ──
  const [picked, setPicked] = useState<string | null>(null);
  const page = usePanelPage(DAYS);
  const { id: openId, open: openPage, close: closePage } = page;
  const textPage = useMemo(() => readTextPage(openId), [openId]);
  // A text that is open stays its agent's, also when another chat opens
  const who = textPage?.agentId ?? picked ?? chatAgentId;
  const name = agents.find((agent) => agent.id === who)?.name ?? who;
  const allKnown = useAgentsKnown();
  const nobody = allKnown && who !== chatAgentId && !agents.some((agent) => agent.id === who);
  if (nobody && picked !== null) setPicked(null);
  const lostPage = nobody || (openId !== null && textPage === null);
  useEffect(() => {
    if (lostPage) closePage();
  }, [closePage, lostPage]);
  const showAgent = useCallback((id: string) => {
    setPicked(id === chatAgentId ? null : id);
    closePage();
  }, [chatAgentId, closePage]);

  const memories = useMemories(who, { active, from: firstWeek });
  const { notes, read } = memories;
  useEffect(() => {
    if (!active) return;
    preloadNotesMarkdown();
    preloadEditor();
  }, [active]);

  // ── What this gateway lets us do ──
  const filesAbsent = useGatewayLacks('agents.files.get');
  const refused = useGatewayRouteUnsupported(memoryRouteKey(who));
  const servesMemory = useGatewayServesMemoryFiles();
  const remote = notes?.daily === 'unavailable';
  // A workspace inside an OpenClaw sandbox is managed on the gateway's own machine
  const sandboxed = remote && !servesMemory;
  const load = usePanelLoad({
    words: PANEL_WORDS.memory(name),
    offered: !(memories.unavailable || refused || (remote && filesAbsent)),
    known: notes !== null,
    // With something to show, the line under the headline says what that is
    error: memories.error !== null && notes !== null ? 'Showing saved memories.' : memories.error,
    retry: () => void read(),
  });
  const readable = load.readable && !sandboxed;

  // ── Where the page goes ──
  const root = useRef<HTMLDivElement>(null);
  const top = useRef<HTMLDivElement>(null);
  const goal = useRef<Goal | null>(null);
  const [, look] = useState(0);
  const goTo = useCallback((next: Goal) => {
    goal.current = next;
    look((n) => n + 1);
  }, []);
  // After every render, since the line may come with a later one
  useEffect(() => {
    const wanted = goal.current;
    if (!wanted) return;
    const line = allIn(root.current, '[data-line]').find((element) => element.dataset.line === wanted.key);
    const part = line ?? allIn(root.current, '[data-part]').find((element) => (wanted.day ? element.dataset.day === wanted.day : element.dataset.part === wanted.part));
    if (!part) return;
    goal.current = null;
    part.scrollIntoView?.({ block: wanted.scroll ?? 'nearest', behavior: wanted.scroll && !isStill() ? 'smooth' : 'auto' });
    if (wanted.focus) part.querySelector<HTMLElement>(line ? 'button' : '.memory-tools button')?.focus({ preventScroll: true });
  });
  const besideBox = useCallback((): Goal | null => {
    const box = root.current?.querySelector<HTMLElement>('[data-open]');
    if (!box) return null;
    const beside = [box.nextElementSibling, box.previousElementSibling].find((element): element is HTMLElement => element instanceof HTMLElement);
    return { key: beside?.dataset.line ?? null, part: box.closest<HTMLElement>('[data-part]')?.dataset.part };
  }, []);

  /** The form at the top was just opened, so it takes the focus. One that comes back with its text does not. */
  const formOpened = useRef(false);
  const formTakesFocus = useCallback(() => {
    const own = formOpened.current;
    formOpened.current = false;
    return own;
  }, []);
  const onForm = useCallback(() => {
    formOpened.current = true;
    if (top.current) top.current.scrollTop = 0;
  }, []);

  const lines = useLineChanges({ agentId: who, memories, goTo, besideBox, onForm });
  const { place, openBox, saveLine } = lines;

  // ── What there is ──
  const memory = notes?.memory ?? null;
  const parsed = useMemo(() => parseNotes(memory ?? ''), [memory]);
  const { days, other } = useMemo(() => groupDays(notes?.days ?? []), [notes?.days]);
  const withNotes = useMemo(() => days.filter((day) => weightOf(day) > 0), [days]);
  const counts = useMemo(() => new Map(withNotes.map((day) => [day.date, weightOf(day)])), [withNotes]);

  const [typed, setTyped] = useState('');
  const search = useMemo(() => searchOf(typed), [typed]);
  const words = search?.words ?? NO_WORDS;

  // ── The open day ──
  const single = search === null && !wide;
  const day = useOpenDay({
    agentId: who, memories, days: withNotes, thisWeek, firstWeek, single, boxDay: place?.file ? dateOfNotes(place.file) : null,
  });
  const { open: openDay, older, reaching, reachBack, pick: pickDay } = day;
  // The newest day with notes is open at first, however long ago it was
  const farAway = active && notes !== null && withNotes.length === 0 && older;
  useEffect(() => {
    if (farAway) void reachBack(null);
  }, [farAway, reachBack]);

  const toDay = async (date: string) => {
    if (!(await saveLine())) return;
    pickDay(date);
    if (!single) goTo({ key: null, day: date, scroll: 'start' });
  };
  const toDayBefore = async () => {
    const date = day.before ?? await reachBack(openDay?.date ?? null);
    if (date) await toDay(date);
  };

  usePickedMemory({
    agentId: who, memories, light: lines.light, goTo, onDay: pickDay,
    onShow: useCallback((id: string) => {
      setTyped('');
      showAgent(id);
    }, [showAgent]),
  });

  // ── What shows ──
  const memoryShown = useMemo(() => showFile({ file: null, notes: parsed, cut: false }, search, place), [parsed, place, search]);
  // An empty file beside others says nothing
  const show = useCallback((files: readonly DayNotes[]) => files
    .map((file) => showFile(file, search, place))
    .filter((file) => file.sections.length > 0), [place, search]);
  const shownDays = useMemo(() => {
    const list = single ? (openDay ? [openDay] : []) : withNotes;
    return list.map((entry) => ({ date: entry.date, files: show(entry.files) })).filter(({ files }) => files.length > 0);
  }, [openDay, show, single, withNotes]);
  const shownOther = useMemo(() => show(other), [other, show]);
  const allShown = useMemo(() => [memoryShown, ...shownDays.flatMap(({ files }) => files), ...shownOther], [memoryShown, shownDays, shownOther]);
  const found = allShown.reduce((sum, file) => sum + file.count, 0);
  const bare = notes !== null && search === null && !older && allShown.every((file) => file.sections.length === 0);

  const onPage = useMemo(() => new Map(allShown.flatMap(({ file, notes: from, sections: shown }) => (
    shown.flatMap(({ section, lines: list }) => list.map(({ key, line }): [string, LineOnPage] => [key, { file, notes: from, section, line }]))
  ))), [allShown]);

  // ── Ways ──
  const [startAt, setStartAt] = useState<number>();
  const editText = async (file: NotesFileName, section: NotesSection, event: { detail: number }, offset?: number) => {
    if (!(await saveLine())) return;
    const text = textPlace(who, file, section, offset ?? 0);
    setStartAt(offset === undefined ? undefined : text.startAt);
    openPage(text.id, event);
  };
  const press = (key: string) => {
    const pressed = onPage.get(key);
    if (!pressed) return;
    const { file, notes: from, section, line } = pressed;
    if (line.own) void openBox(placeOfLine(file, from, section, line), line.text);
    else void editText(file, section, { detail: 1 }, line.start);
  };
  // The lines are drawn once and call what is newest
  const latest = useRef({ press, editText });
  useEffect(() => { latest.current = { press, editText }; });
  const openPath = useMemo(() => (who === chatAgentId && onOpenPath ? (path: string) => void onOpenPath(path) : undefined), [chatAgentId, onOpenPath, who]);

  const linesPage = useMemo((): LinesPage => ({
    agentId: who, agentName: name, words, open: place, trouble: lines.trouble, saving: lines.savingLine, fresh: lines.fresh, takesFocus: lines.takesFocus,
    onOpen: (key) => latest.current.press(key),
    onSave: (event) => void lines.saveLine(event),
    onCancel: lines.cancelLine,
    onForget: (event) => void lines.forget(event),
    onAddLine: (file, section) => void lines.openBox({ file, kind: 'new', section: sectionAddress(section) }),
    onEditText: (file, section, event) => void latest.current.editText(file, section, event),
    onOpenPath: openPath,
  }), [lines, name, openPath, place, who, words]);

  // ── A new memory ──
  const adding = useNewMemory(who)?.shown === true;
  const sections = useMemo((): SectionChoice[] => parsed.sections.filter(({ title }) => title !== null).map((section) => ({
    address: sectionAddress(section),
    label: `${plainTitle(section.title ?? '')}${section.occurrence > 0 ? ` (${section.occurrence + 1})` : ''}`,
  })), [parsed]);
  const addButton = useRef<HTMLButtonElement>(null);
  const openForm = async (called?: string) => {
    if (!(await saveLine())) return;
    onForm();
    // It stands there already, so nothing opens that would take the focus
    if (adding) root.current?.querySelector<HTMLElement>('.memory-new-text')?.focus();
    const before = newMemories.of(who);
    const under = before ? before.under : sections[0]?.address ?? null;
    newMemories.set(who, { text: before?.text ?? '', name: called ?? before?.name ?? '', under: called === undefined ? under : null, shown: true });
    closePage();
  };
  const cancelForm = () => {
    newMemories.set(who, null);
    lines.clearNewTrouble();
    addButton.current?.focus();
  };
  const sendForm = async (event: { detail: number }) => {
    if (await lines.remember(event)) setTyped('');
  };

  // ── Parts ──
  const lit = useMemo(() => new Set(search ? shownDays.map(({ date }) => date) : wide ? [today] : []), [search, shownDays, today, wide]);
  const strip = (
    <DayStrip
      lastWeek={day.lastWeek}
      counts={counts}
      open={single ? openDay?.date ?? null : null}
      lit={lit}
      searching={search !== null}
      now={time}
      onPick={(date) => void toDay(date)}
    />
  );
  const stripPart = (called: string) => <PanelPart className="memory-weeks" name={called} aria-label="Daily notes">{strip}</PanelPart>;
  const steps = (
    <div className="memory-steps">
      <ToolButton icon={ChevronLeft} label="The day before with notes" disabled={day.before === null && !older} onClick={() => void toDayBefore()} />
      <ToolButton icon={ChevronRight} label="The next day with notes" disabled={day.after === null} onClick={() => { if (day.after) void toDay(day.after); }} />
    </div>
  );
  const dayParts = shownDays.map(({ date, files }) => {
    const called = dayWords(date, time);
    return (
      <FileParts
        // The strip stays the same one when another day opens, and the focus in it as well
        key={single ? 'open' : date}
        files={files}
        name={called.name}
        label={called.full}
        date={date}
        className={single ? 'memory-one' : ''}
        words={<><p className="type-small leading-[1.3rem]">{called.date}</p>{single && steps}</>}
        above={single && strip}
      />
    );
  });
  const otherParts = <FileParts files={shownOther} name="Other notes" label="Other notes" />;
  const olderNotes = older && !single && (
    <p className="type-small memory-older">
      {search ? 'Older notes were not searched. ' : 'There are older notes. '}
      <WordButton disabled={reaching} onClick={() => void reachBack(withNotes[withNotes.length - 1]?.date ?? null, search !== null)}>{search ? 'Search them too' : 'Show more'}</WordButton>
    </p>
  );
  const farDays = (
    <PanelPart name="Daily notes">
      <p className="type-small memory-said">The daily notes are on another machine and cannot be read from here.</p>
    </PanelPart>
  );
  /** What stands above the sections in a narrow panel. */
  let daily: ReactNode = dayParts;
  if (remote) daily = farDays;
  else if (search && dayParts.length > 0) daily = <>{stripPart('Daily notes')}{dayParts}</>;
  else if (!search && dayParts.length === 0 && !bare) {
    daily = (
      <PanelPart className="memory-part memory-one" name="Daily notes" aria-label="Daily notes" margin={steps}>
        {strip}
        <p className="type-small memory-said">{reaching || farAway ? 'Looking for older notes.' : 'No daily notes yet.'}</p>
      </PanelPart>
    );
  }

  let title = remote ? `What ${name} remembers` : notedToday(name, days.find(({ date }) => date === today)?.lines ?? 0);
  let note = 'Click any line to change it.';
  if (search) {
    title = linesMention(found, search.query);
    if (found === 0) note = `Try another word, or add it if ${name} should know.`;
    else note = lit.size > 0 ? 'The days it comes up are lit.' : remote ? 'Only MEMORY.md was searched.' : 'None of them is in a daily note.';
  } else if (bare) {
    title = `${name} remembers nothing yet`;
    note = 'Write down what it should know. It keeps notes of its own as you work.';
  }

  const list = (
    <>
      {load.bar && (
        <PanelBar>
          <AgentKeys label="Whose memory to show" agents={agents} picked={who} onPick={(id) => { if (id !== null) showAgent(id); }} />
          <PanelSearch label={`Search what ${name} remembers`} value={typed} onChange={setTyped} />
          <Button ref={addButton} size="row" {...changes} disabled={sandboxed} onClick={() => void openForm()}><Plus aria-hidden="true" />Add</Button>
        </PanelBar>
      )}
      <PanelScroll ref={top}>
        {readable && adding && (
          <NewMemoryForm
            key={who}
            agentId={who}
            agentName={name}
            sections={sections}
            trouble={lines.newTrouble}
            saving={lines.savingNew}
            takesFocus={formTakesFocus}
            onSave={(event) => void sendForm(event)}
            onCancel={cancelForm}
          />
        )}
        {sandboxed && load.state === 'ready' ? (
          <PanelLead
            title={`${name}'s workspace is in a sandbox`}
            note="Memory management is not available when the workspace lives inside an OpenClaw sandbox. View and edit memories directly on the gateway host."
          />
        ) : <PanelLead load={load} title={title} note={note} />}
        {readable && (
          <>
            {bare && !adding && (
              <PanelPart name="Start with">
                <div className="memory-starters">
                  {STARTERS.map((starter) => (
                    <button key={starter.name} type="button" className="surface-plate memory-starter" data-lift="near" {...changes} onClick={() => void openForm(starter.name)}>
                      <span className="type-card leading-[1.5rem]">{starter.name}</span>
                      <span className="type-small leading-[1.3rem]">{starter.about}</span>
                    </button>
                  ))}
                </div>
              </PanelPart>
            )}
            {!wide && daily}
            {memoryShown.sections.map((shown) => <SectionPart key={shown.key} shown={shown} />)}
            {!wide && otherParts}
            {!wide && olderNotes}
            <div className="memory-end" />
          </>
        )}
      </PanelScroll>
    </>
  );

  return (
    <LinesContext.Provider value={linesPage}>
      <div className="memory-tab" ref={root}>
        <PanelPages page={page} list={list}>
          {(id) => {
            const text = readTextPage(id);
            if (text) {
              return (
                <NotesEditor page={text} whose={who === chatAgentId ? undefined : name} memories={memories} startAt={startAt} now={time} onBack={closePage} onRenamed={(next) => openPage(textPageId(next))} />
              );
            }
            return (
              <>
                <PanelBar><h2 className="type-card">Daily notes</h2></PanelBar>
                <PanelScroll>
                  {readable && (remote ? farDays : <>{stripPart('Five weeks')}{dayParts}{otherParts}{olderNotes}</>)}
                  <div className="memory-end" />
                </PanelScroll>
              </>
            );
          }}
        </PanelPages>
      </div>
    </LinesContext.Provider>
  );
}
