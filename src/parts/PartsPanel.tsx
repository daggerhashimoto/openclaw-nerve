import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { Maximize2, Pencil, Plus, Trash2 } from 'lucide-react';
import { AgentKey } from '@/components/ui/AgentKey';
import { Button } from '@/components/ui/button';
import { Switch } from '@/components/ui/switch';
import { Toast } from '@/components/ui/Toast';
import { ToolButton } from '@/components/ui/ToolButton';
import { useToast } from '@/hooks/useToast';
import { agentKeyLetters } from '@/lib/agentKeys';
import {
  AgentKeys, PanelBack, PanelBar, PanelBarEnd, PanelLead, PanelPages, PanelPart, PanelScroll, PanelSearch, PanelTitle, PANEL_WORDS,
  useChanges, usePanelLoad, usePanelPage, type PanelSource,
} from '@/features/workspace/panel';
import { PanelContext, type PanelValue } from '@/features/workspace/panel/panelContext';
import { WorkspaceTabs, type TabLamps } from '@/features/workspace/WorkspaceTabs';
import type { PanelTab } from '@/features/workspace/sidePanelState';
import '@/features/workspace/panel/panel.css';

const NAMES = ['Ada', 'Bruno', 'Nora', 'Alma', 'Mira', 'Kai', 'Studio', 'Juno', 'Echo', 'Lumen', 'Orbit', 'Pixel'];
const FLEET = NAMES.map((name) => ({ id: name.toLowerCase(), name }));
const ROWS = ['Nightly backup', 'Old downloads', 'Price check', 'Weekly digest'];

const LOADED: PanelSource = { words: PANEL_WORDS.crons, known: true };

interface SampleProps {
  name: string;
  width: number;
  source?: PanelSource;
  fleet?: number;
  /** The connection is gone since this moment. */
  since?: number;
  tab?: PanelTab;
  lamps?: TabLamps;
  /** Opens this page at first. */
  page?: string;
}

function Content({ source, agents }: { source: PanelSource; agents: { id: string; name: string; letters: string }[] }) {
  const [who, setWho] = useState<string | null>(null);
  const [search, setSearch] = useState('');
  const load = usePanelLoad(source);
  const changes = useChanges();
  const page = usePanelPage(ROWS[1]);
  return (
    <PanelPages
      page={page}
      list={(
        <>
          {load.bar && (
            <PanelBar>
              <AgentKeys all label="Whose crons to show" agents={agents} picked={who} onPick={setWho} />
              <PanelSearch label="Search crons" value={search} onChange={setSearch} />
              <Button size="row" {...changes}><Plus aria-hidden="true" />New cron</Button>
            </PanelBar>
          )}
          <PanelScroll>
            <PanelLead load={load} title="Nightly backup runs next" note="At 02:00, in 3 hours." />
            {load.readable && ROWS.map((row) => (
              <PanelPart key={row} name="Part" margin={<p className="type-small">In the margin</p>} data-row={row} className={page.shown === row ? 'bg-picked' : undefined}>
                <button type="button" className="type-text cursor-pointer py-[0.2667rem]" onClick={(event) => page.open(row, event)}>{row}</button>
              </PanelPart>
            ))}
          </PanelScroll>
        </>
      )}
    >
      {(id) => (
        <>
          <PanelBar>
            <PanelBack onClick={page.close}>All crons</PanelBack>
            <PanelBarEnd>
              <ToolButton icon={Trash2} label="Delete" {...changes} />
              <ToolButton icon={Pencil} label="Edit" word {...changes} />
              <Switch checked onCheckedChange={() => {}} aria-label={id} {...changes} />
            </PanelBarEnd>
          </PanelBar>
          <PanelScroll>
            <PanelTitle
              agentKey={<AgentKey size={36} name="Ada" letters="A" decorative />}
              title={id}
              action={<Button variant="main" {...changes} aria-label="Run now">Run</Button>}
            >
              One sentence on where it stands, and on what comes next.
            </PanelTitle>
            <PanelPart name="Task"><p className="type-title">Delete downloads nobody opened for a month, and say how much room that made.</p></PanelPart>
            <PanelPart name="Runs" margin={<p className="type-small">Usually 12s</p>}><p className="type-text leading-[1.8667rem]">Nothing to delete</p></PanelPart>
          </PanelScroll>
        </>
      )}
    </PanelPages>
  );
}

/** One panel with sample content, as wide as it says. */
function Sample({ name, width, source = LOADED, fleet = 3, since, tab = 'crons', lamps, page }: SampleProps) {
  const [open, setOpen] = useState(tab);
  const toast = useToast();
  const { show } = toast;
  const agents = useMemo(() => {
    const some = FLEET.slice(0, fleet);
    const letters = agentKeyLetters(some);
    return some.map((agent) => ({ ...agent, letters: letters.get(agent.id) ?? '' }));
  }, [fleet]);
  const value = useMemo<PanelValue>(() => ({
    tab: `${name}` as PanelTab, active: true, wide: width >= 940, compact: false, request: null, tell: show,
    lost: { since: since ?? null, trying: false, tryNow: () => {} },
  }), [name, width, since, show]);
  return (
    <div className="parts-panel" style={{ width: `calc(${width} * var(--u))` }} data-panel-sample={name}>
      <section className="side-panel" data-tab={open} data-cut={since === undefined ? undefined : ''} aria-label={name}>
        <div className="panel-head">
          <WorkspaceTabs activeTab={open} onTabChange={setOpen} lamps={lamps ?? {}} />
          <ToolButton className="panel-whole" icon={Maximize2} label="Use the whole window" onClick={() => show({ text: 'Forgotten.', undo: () => {} })} />
        </div>
        <div className="panel-body">
          <div className="panel-tabpanel">
            <PanelContext.Provider value={value}>
              <OpenAt page={page}><Content source={source} agents={agents} /></OpenAt>
            </PanelContext.Provider>
          </div>
        </div>
        <Toast control={toast} />
      </section>
    </div>
  );
}

function OpenAt({ page, children }: { page?: string; children: ReactNode }) {
  const { open, close } = usePanelPage();
  useEffect(() => {
    if (page) open(page);
    else close();
  }, [page, open, close]);
  return children;
}

const FAILED: TabLamps = { crons: { state: 'error', label: 'One failed' }, tasks: { state: 'operator', label: 'Waiting on you' } };
const HOUR = 3_600_000;

/** The shared parts of the side panel, in the widths and states every tab goes through. */
export function PartsPanel() {
  const [since] = useState(() => Date.now() - HOUR);
  return (
    <section className="parts-group" aria-label="Side panel">
      <h2 className="type-card">Side panel</h2>
      <div className="parts-panels">
        <Sample name="loading" width={608} source={{ words: PANEL_WORDS.crons, known: false }} lamps={{ tasks: FAILED.tasks }} />
        <Sample name="failed" width={608} source={{ words: PANEL_WORDS.memory('Ada'), known: false, error: 'timeout after 10000ms', retry: () => {} }} lamps={FAILED} />
        <Sample name="absent" width={608} source={{ words: PANEL_WORDS.crons, known: false, offered: false }} lamps={{ tasks: FAILED.tasks }} />
        <Sample name="cut" width={608} since={since} lamps={FAILED} />
        <Sample name="stale" width={608} source={{ words: PANEL_WORDS.crons, known: true, error: 'Timed out', retry: () => {} }} />
        <Sample name="list" width={608} lamps={FAILED} />
        <Sample name="page" width={608} page="Old downloads" />
        <Sample name="many agents" width={608} fleet={12} />
        <Sample name="narrow" width={440} fleet={12} />
        <Sample name="side by side" width={1240} fleet={12} />
      </div>
    </section>
  );
}
