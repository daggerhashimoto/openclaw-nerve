import { useMemo, useState, type ReactNode } from 'react';
import { ArrowUpRight, Mic, MoreHorizontal, Paperclip, Pencil, Play, Plus, Search, Trash2 } from 'lucide-react';
import { AgentKey, AgentKeyButton, KeyWordButton } from '@/components/ui/AgentKey';
import { Button } from '@/components/ui/button';
import { Chip, ChipButton } from '@/components/ui/Chip';
import { Choice } from '@/components/ui/Choice';
import { Diamond, RuleNode, type DiamondState } from '@/components/ui/Diamond';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from '@/components/ui/dialog';
import { InlineSelect } from '@/components/ui/InlineSelect';
import { Input, TextBox } from '@/components/ui/input';
import { Keycap } from '@/components/ui/Keycap';
import { Lamp } from '@/components/ui/Lamp';
import { Meter } from '@/components/ui/Meter';
import { Menu, MenuCheck, MenuChoice, MenuChoices, MenuContent, MenuItem, MenuLabel, MenuRule, MenuTrigger } from '@/components/ui/Menu';
import { NumberKey, Option, OptionList } from '@/components/ui/Options';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/Popover';
import { SentenceSetting } from '@/components/ui/SentenceSetting';
import { Step, StepLine, Steps } from '@/components/ui/Steps';
import { Switch } from '@/components/ui/switch';
import { Table } from '@/components/ui/Table';
import { TabStrip } from '@/components/ui/TabStrip';
import { Toast } from '@/components/ui/Toast';
import { ToolButton } from '@/components/ui/ToolButton';
import { WordButton } from '@/components/ui/WordButton';
import { useToast } from '@/hooks/useToast';
import { agentKeyLetters } from '@/lib/agentKeys';
import type { PaneState } from '@/lib/paneState';

const STATES: readonly PaneState[] = ['off', 'live', 'operator', 'error'];
const FLEET = [
  { id: 'atlas', name: 'Atlas' },
  { id: 'arrow', name: 'Arrow' },
  { id: 'forge', name: 'Forge' },
  { id: 'scout', name: 'Scout' },
];
const DIAMONDS: readonly DiamondState[] = ['done', 'now', 'needs', 'failed', 'next', 'stopped', 'steered', 'nothing', 'picked', 'mark'];

function Group({ name, children }: { name: string; children: ReactNode }) {
  return (
    <section className="parts-group" aria-label={name}>
      <h2 className="type-card">{name}</h2>
      <div className="parts-states">{children}</div>
    </section>
  );
}

const STRIP = [{ id: 'link', name: 'Connection' }, { id: 'sound', name: 'Audio' }, { id: 'look', name: 'Appearance', disabled: true }] as const;

function TabsOnARule() {
  const [open, setOpen] = useState<(typeof STRIP)[number]['id']>('link');
  return (
    <div className="flex h-[2.9333rem] w-full border-b border-border">
      <TabStrip label="A strip of tabs" tabs={STRIP} active={open} onChange={setOpen} />
    </div>
  );
}

function State({ name, wide = false, children }: { name: string; wide?: boolean; children: ReactNode }) {
  return (
    <div className={wide ? 'parts-state parts-state-wide' : 'parts-state'}>
      {children}
      <span className="type-mono">{name}</span>
    </div>
  );
}

/** Every state the design's sheet leaves out. What the pointer changes shows when you point at it. */
export function PartsStates() {
  const letters = useMemo(() => agentKeyLetters(FLEET), []);
  const [agent, setAgent] = useState<string | null>(null);
  const [one, setOne] = useState(2);
  const [many, setMany] = useState<readonly number[]>([1, 3]);
  const [model, setModel] = useState('sonnet');
  const [effort, setEffort] = useState('medium');
  const [clock, setClock] = useState('14:00');
  const [every, setEvery] = useState('30');
  const [hidden, setHidden] = useState(true);
  const [when, setWhen] = useState<'days' | 'interval' | 'once'>('interval');
  const toast = useToast();

  const step = (direction: 1 | -1) => {
    const [hours, minutes] = clock.split(':').map(Number);
    const next = (((hours * 60 + minutes + direction * 15) % 1440) + 1440) % 1440;
    setClock(`${String(Math.floor(next / 60)).padStart(2, '0')}:${String(next % 60).padStart(2, '0')}`);
  };

  return (
    <div className="parts-more">
      <Group name="Button">
        <State name="main"><Button variant="main">Save</Button></State>
        <State name="main, busy"><Button variant="main" busy>Save</Button></State>
        <State name="main, off"><Button variant="main" disabled>Save</Button></State>
        <State name="main, 32"><Button variant="main" size="row">Approve</Button></State>
        <State name="outlined, busy"><Button busy keycap="↵">Send</Button></State>
        <State name="outlined, off"><Button disabled>Skip</Button></State>
        <State name="with an icon, 32"><Button size="row"><Plus aria-hidden="true" />New task</Button></State>
        <State name="danger"><Button variant="danger">Delete</Button></State>
        <State name="quiet"><Button variant="quiet">Keep it</Button></State>
        <State name="28"><Button size="small">Clear</Button></State>
        <State name="with the focus"><span className="parts-focus"><Button>Skip</Button></span></State>
        <State name="stays on"><Button aria-pressed>Speaker</Button></State>
      </Group>
      <Group name="Tool, word, keycap">
        <State name="tool"><ToolButton icon={Paperclip} label="Attach files" /></State>
        <State name="on"><ToolButton icon={Mic} label="Dictate" pressed /></State>
        <State name="off"><ToolButton icon={Trash2} label="Delete" disabled /></State>
        <State name="with a word"><ToolButton icon={Pencil} label="Edit" word /></State>
        <State name="word only"><ToolButton label="Cancel" word /></State>
        <State name="muted"><span className="type-text"><WordButton>Open</WordButton></span></State>
        <State name="blue"><span className="type-text"><WordButton tone="info">Open this run in the chat</WordButton></span></State>
        <State name="ink"><span className="type-text"><WordButton tone="ink">Edit as text</WordButton></span></State>
        <State name="failed"><span className="type-text"><WordButton tone="failed">Run now</WordButton></span></State>
        <State name="off"><span className="type-text"><WordButton disabled>Undo</WordButton></span></State>
        <State name="keycaps"><span className="parts-pieces"><Keycap>↵</Keycap><Keycap>⌘S</Keycap><Keycap>Esc</Keycap></span></State>
      </Group>
      <Group name="Agent key">
        {([22, 28, 36] as const).map((size) => (
          <State key={size} name={`${size}: rests, works, waits, failed, picked`}>
            <span className="parts-pieces">
              {STATES.map((state) => <AgentKey key={state} name="Forge" size={size} state={state} />)}
              <AgentKey name="Forge" size={size} picked />
            </span>
          </State>
        ))}
        <State name="two letters">
          <span className="parts-pieces">
            {([22, 28, 36] as const).map((size) => <AgentKey key={size} name="Atlas" letters="At" size={size} />)}
          </span>
        </State>
        <State name="keys that filter">
          <span className="parts-keys" role="group" aria-label="Show one agent">
            <KeyWordButton picked={agent === null} onClick={() => setAgent(null)}>All</KeyWordButton>
            {FLEET.map(({ id, name }) => (
              <AgentKeyButton key={id} agentId={id} name={name} letters={letters.get(id)} picked={agent === id} onClick={() => setAgent(id)} />
            ))}
          </span>
        </State>
        <State name="one that acts, under the pointer"><AgentKeyButton name="Atlas" letters="At" act={<Play />} aria-label="Run Atlas's cron" /></State>
        <State name="something new"><KeyWordButton dashed aria-label="New agent"><Plus aria-hidden="true" /></KeyWordButton></State>
      </Group>
      <Group name="Diamonds and nodes">
        {DIAMONDS.map((state) => (
          <State key={state} name={state}><span className="parts-pieces"><Diamond state={state} /></span></State>
        ))}
        <State name="list mark, 5"><span className="parts-pieces"><Diamond state="mark" size={5} /></span></State>
        <State name="nodes where rules cross">
          <span className="parts-cross">
            <span className="parts-cross-line" />
            <RuleNode style={{ left: '50%', top: '50%' }} />
          </span>
        </State>
        <State name="lying, 12 and 10 apart">
          <span className="parts-pieces">
            <StepLine steps={['done', 'done', 'failed', 'needs', 'next']} label="Step 4 of 5" />
            <StepLine steps={['done', 'now', 'next']} gap={10} label="Step 2 of 3" />
          </span>
        </State>
      </Group>
      <Group name="Steps">
        <State name="every state" wide>
          <Steps label="Every state">
            <Step state="done" on="src/api/signup.ts" mono time="8s">Read the signup handler</Step>
            <Step state="failed" time="30s">Stopped after 30 seconds, its time limit</Step>
            <Step state="steered">Use the same limit for password resets</Step>
            <Step state="needs" on="needs your OK">Deploy to staging</Step>
            <Step state="now" on="npm test -- signup" mono time="0:41">Test the limiter</Step>
            <Step state="stopped">You stopped it</Step>
            <Step state="next">Open the pull request, once the words are long enough to need a second line beside their diamond</Step>
          </Steps>
        </State>
      </Group>
      <Group name="Lamps">
        <State name="with labels, no words">
          <span className="parts-pieces">
            <Lamp state="live" label="Works" />
            <Lamp state="operator" label="Waits for you" />
            <Lamp state="error" label="Failed" />
            <Lamp state="ran" label="Ran" />
            <Lamp state="off" label="Rests" />
          </span>
        </State>
        <State name="arriving text"><span className="type-reading arriving">The limit holds at 5 signups</span></State>
      </Group>
      <Group name="Options">
        <State name="44, one answer" wide>
          <OptionList size={44} labelWidth={210} label="Which database?">
            <Option number={1} label="Stay on Postgres" description="Nothing new to run." picked={one === 1} onClick={() => setOne(1)} />
            <Option number={2} label="Add pgvector now" recommended description="An extension on the database you have." picked={one === 2} onClick={() => setOne(2)} />
            <Option number={3} label="Hosted vector database" description="Best filtering, about $70 a month." picked={one === 3} disabled />
          </OptionList>
        </State>
        <State name="50, several answers, with the hard shadow" wide>
          <OptionList multiple print label="What may it change?">
            {['The schema', 'The seed data', 'The docs'].map((label, index) => (
              <Option
                key={label}
                number={index + 1}
                label={label}
                picked={many.includes(index + 1)}
                onClick={() => setMany(many.includes(index + 1) ? many.filter((n) => n !== index + 1) : [...many, index + 1])}
              />
            ))}
          </OptionList>
        </State>
        <State name="number keys"><span className="parts-pieces"><NumberKey>1</NumberKey><NumberKey picked>2</NumberKey></span></State>
      </Group>
      <Group name="Chips, choice, switch">
        <State name="only shows"><Chip>launch</Chip></State>
        <State name="can go"><Chip onRemove={() => undefined} removeLabel="Remove launch">launch</Chip></State>
        <State name="off"><ChipButton disabled>High</ChipButton></State>
        <State name="adds"><ChipButton dashed><Plus aria-hidden="true" />label</ChipButton></State>
        <State name="one part off">
          <Choice
            label="When"
            value={when}
            onChange={setWhen}
            options={[{ value: 'days', label: 'Days' }, { value: 'interval', label: 'Interval' }, { value: 'once', label: 'Once', disabled: true }]}
          />
        </State>
        <State name="switches, off">
          <span className="parts-pieces">
            <Switch checked onCheckedChange={() => undefined} disabled aria-label="On, off limits" />
            <Switch checked={false} onCheckedChange={() => undefined} disabled aria-label="Off, off limits" />
          </span>
        </State>
      </Group>
      <Group name="Tabs on a rule, meter, range">
        <State name="tab strip" wide><TabsOnARule /></State>
        {(['ran', 'info', 'operator', 'red'] as const).map((tone, index) => (
          <State key={tone} name={`meter, ${tone}`}><span style={{ display: 'block', width: '8rem' }}><Meter percent={[34, 24, 82, 96][index]} tone={tone} /></span></State>
        ))}
        <State name="range"><input type="range" className="range" defaultValue={60} aria-label="Volume" /></State>
        <State name="range at 0"><input type="range" className="range" defaultValue={0} data-off="" aria-label="Volume, off" /></State>
      </Group>
      <Group name="Fields">
        <State name="32"><Input className="parts-field" defaultValue="Daily brief" aria-label="Name" /></State>
        <State name="36"><Input size={36} className="parts-field" placeholder="Name" aria-label="Name, 36" /></State>
        <State name="wrong"><Input invalid mono className="parts-field" defaultValue="0 25 * * *" aria-label="Expression" /></State>
        <State name="off"><Input disabled icon={Search} className="parts-field" placeholder="Search" aria-label="Search, off" /></State>
        <State name="with an end"><Input icon={Search} className="parts-field" defaultValue="launch" aria-label="Find" end={<span className="type-mono">9</span>} /></State>
        <State name="a box to write in" wide><TextBox aria-label="Task" defaultValue="Draft the changelog post from the changes merged since last Monday. Lead with what people asked for." /></State>
      </Group>
      <Group name="In a sentence">
        <State name="pick, or type over; Up and Down step" wide>
          <span className="type-title">
            {'Mondays at '}
            <SentenceSetting
              label="Time"
              typed
              value={clock}
              onChange={setClock}
              onStep={step}
              invalid={!/^([01]\d|2[0-3]):[0-5]\d$/.test(clock)}
              options={['08:00', '09:00', '14:00'].map((value) => ({ value, label: value }))}
            />
            {', then every '}
            <SentenceSetting label="Minutes" typed value={every} onChange={setEvery} onStep={(by) => setEvery(String(Math.max(1, Number(every) + by)))} />
            {' minutes, on '}
            <SentenceSetting
              label="Model"
              value={model}
              onChange={setModel}
              options={[{ value: 'sonnet', label: 'Claude Sonnet 5.5', side: 'Claude' }, { value: 'luna', label: 'GPT-6 Luna', side: 'Codex' }]}
            />
          </span>
        </State>
      </Group>
      <Group name="Table">
        <State name="13 on 20" wide>
          <Table>
            <thead><tr><th scope="col">Day</th><th scope="col">What happened</th><th scope="col" data-number="">Signups</th></tr></thead>
            <tbody>
              <tr><td>Thursday</td><td>The launch post went out</td><td data-number="">512</td></tr>
              <tr><td>Friday</td><td>It settled</td><td data-number="">208</td></tr>
            </tbody>
          </Table>
        </State>
      </Group>
      <Group name="Surfaces">
        <State name="cards: rests, works, waits, failed, finished; the first rises under the pointer" wide>
          <div className="parts-cards">
            {(['rest', 'live', 'operator', 'error', 'done'] as const).map((state) => (
              <div
                key={state}
                className="surface-plate parts-card"
                data-edge={state === 'rest' || state === 'done' ? undefined : state}
                data-rest={state === 'done' ? '' : undefined}
                data-lift={state === 'done' ? undefined : 'near'}
              >
                <span className="type-mono">docs</span>
                <span className="type-card">Write the ship notes</span>
              </div>
            ))}
          </div>
        </State>
        <State name="the message box: a field's line" wide>
          <div className="surface-plate parts-card" data-line="field" data-edge="live"><span className="type-reading text-muted-foreground">Follow up with Forge</span></div>
        </State>
        <State name="graph paper, a card in the hand, and its place">
          <div className="parts-board paper-graph">
            <div className="paper-hatch" />
            <div className="surface-plate parts-card" data-lift="hand" data-edge="live"><span className="type-card">Light theme screenshots</span></div>
          </div>
        </State>
        <State name="the wash"><div className="parts-board paper-wash" /></State>
      </Group>
      <Group name="Menus and windows">
        <State name="menu">
          <Menu>
            <MenuTrigger><ToolButton label="Claude Sonnet 5.5" word /></MenuTrigger>
            <MenuContent>
              <MenuLabel>Model</MenuLabel>
              <MenuChoices label="Model" value={model} onValueChange={setModel}>
                <MenuChoice value="sonnet" side="Claude">Claude Sonnet 5.5</MenuChoice>
                <MenuChoice value="luna" side="Codex">GPT-6 Luna</MenuChoice>
              </MenuChoices>
              <MenuRule />
              <MenuCheck checked={hidden} onCheckedChange={(next) => setHidden(next === true)}>Hide crons</MenuCheck>
              <MenuItem icon={ArrowUpRight} side="⌘O">Open in Chat</MenuItem>
              <MenuItem icon={Pencil} disabled>Rename</MenuItem>
              <MenuItem icon={Trash2} tone="failed">Delete</MenuItem>
            </MenuContent>
          </Menu>
        </State>
        <State name="popover">
          <Popover>
            <PopoverTrigger><ToolButton icon={MoreHorizontal} label="More" /></PopoverTrigger>
            <PopoverContent aria-label="More"><p className="type-text parts-pad">Anything that is not a list of actions.</p></PopoverContent>
          </Popover>
        </State>
        <State name="select">
          <InlineSelect ariaLabel="Effort" value={effort} onChange={setEffort} options={[{ value: 'low', label: 'Low' }, { value: 'medium', label: 'Medium' }, { value: 'high', label: 'High' }]} />
        </State>
        <State name="window">
          <Dialog>
            <DialogTrigger asChild><Button size="row">Open a window</Button></DialogTrigger>
            <DialogContent>
              <DialogHeader>
                <DialogTitle>Remove Scout?</DialogTitle>
                <DialogDescription>Its 12 chats go with it. This cannot be undone.</DialogDescription>
              </DialogHeader>
              <DialogFooter>
                <Button size="row">Keep it</Button>
                <Button size="row" variant="danger">Remove</Button>
              </DialogFooter>
            </DialogContent>
          </Dialog>
        </State>
        <State name="the surface, as menus and toasts have it"><div className="surface-float parts-card type-text">6 right and 6 down</div></State>
      </Group>
      <Group name="Toast">
        <State name="20 above the lower edge of its place, for 6 seconds" wide>
          <div className="parts-place">
            <span className="parts-pieces parts-pad">
              <Button size="row" onClick={() => toast.show({ text: 'Moved to Backlog.', undo: () => undefined })}>With Undo</Button>
              <Button size="row" onClick={() => toast.show({ text: 'Sent back. Forge is on it again.' })}>Without</Button>
            </span>
            <Toast control={toast} />
          </div>
        </State>
      </Group>
    </div>
  );
}
