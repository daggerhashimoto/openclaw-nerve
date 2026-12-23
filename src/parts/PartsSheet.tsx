import { useState, type ReactNode } from 'react';
import { Mic, RefreshCw, Search } from 'lucide-react';
import { AgentKey } from '@/components/ui/AgentKey';
import { Button } from '@/components/ui/button';
import { ChipButton } from '@/components/ui/Chip';
import { Choice } from '@/components/ui/Choice';
import { Input } from '@/components/ui/input';
import { Keycap } from '@/components/ui/Keycap';
import { Lamp, type LampState } from '@/components/ui/Lamp';
import { Option, OptionList } from '@/components/ui/Options';
import { SentenceSetting } from '@/components/ui/SentenceSetting';
import { Step, StepLine, Steps } from '@/components/ui/Steps';
import { Switch } from '@/components/ui/switch';
import { ToolButton } from '@/components/ui/ToolButton';
import { WordButton } from '@/components/ui/WordButton';

const nothing = () => undefined;

function Shown({ caption, left, children }: { caption: ReactNode; left: number; children: ReactNode }) {
  return (
    <div className="parts-shown" style={{ left: `calc(${left} * var(--u))` }}>
      <div className="parts-pieces">{children}</div>
      <span className="type-mono">{caption}</span>
    </div>
  );
}

function Row({ name, height, nameTop, children }: { name: string; height: number; nameTop: number; children: ReactNode }) {
  return (
    <section className="parts-row" style={{ height: `calc(${height} * var(--u))` }} aria-label={name}>
      <h2 className="type-card" style={{ paddingTop: `calc(${nameTop} * var(--u))` }}>{name}</h2>
      <div className="parts-content">{children}</div>
    </section>
  );
}

const SWATCHES: ReadonlyArray<readonly [string, string]> = [
  ['ground', 'background'],
  ['card', 'plate'],
  ['rule', 'border'],
  ['edge', 'edge'],
  ['muted', 'muted-foreground'],
  ['ink', 'foreground'],
  ['heading', 'heading'],
  ['button', 'primary'],
  ['works', 'live'],
  ['waits', 'operator'],
  ['failed', 'red'],
];

const LAMPS: ReadonlyArray<readonly [LampState, string, string, number]> = [
  ['live', 'works', 'text-live-text', 0],
  ['operator', 'waits for you', 'text-operator-text', 88],
  ['error', 'failed', 'text-red-text', 229],
  ['ran', 'ran', '', 312],
  ['off', 'rests', 'text-muted-foreground', 380],
];

/** The design's own sheet of parts. */
export function PartsSheet() {
  const [days, setDays] = useState<'days' | 'interval' | 'once'>('days');
  const [option, setOption] = useState(1);
  const [on, setOn] = useState(true);
  const [off, setOff] = useState(false);
  const [high, setHigh] = useState(true);
  const [agent, setAgent] = useState('atlas');
  const [when, setWhen] = useState('weekdays');

  return (
    <div className="parts-sheet" data-testid="parts-sheet">
      <Row name="Type" height={128} nameTop={33}>
        <div className="parts-line parts-type-large">
          <span className="type-display">Display 32</span>
          <span className="type-heading">Heading 25.6</span>
          <span className="type-question">Question 21.6</span>
          <span className="type-title">Title 18.4</span>
        </div>
        <div className="parts-line parts-type-small">
          <span className="type-card">Card 15</span>
          <span className="type-reading">Reading 16</span>
          <span className="type-text">Text 14</span>
          <span className="type-small">Small 13</span>
          <span className="type-mono">Mono 12</span>
        </div>
      </Row>
      <Row name="Colors" height={105} nameTop={26.75}>
        <div className="parts-swatches">
          {SWATCHES.map(([name, token], index) => (
            <Shown key={name} caption={name} left={index * 64}>
              <span className="parts-swatch" style={{ backgroundColor: `var(--color-${token})` }} />
            </Shown>
          ))}
        </div>
      </Row>
      <Row name="Buttons" height={106} nameTop={26.75}>
        <Shown caption="main, 36" left={0}><Button variant="main" keycap="↵">Submit answer</Button></Shown>
        <Shown caption="outlined, 36" left={171}><Button>Skip</Button></Shown>
        <Shown caption="in rows, 32" left={283}><Button size="row">Allow once</Button></Shown>
        <Shown caption="tools, 32" left={405}>
          <ToolButton icon={RefreshCw} label="Refresh" />
          <ToolButton icon={Mic} label="Dictate" />
        </Shown>
        <Shown caption="a word" left={505}><span className="type-text"><WordButton>Deny</WordButton></span></Shown>
        <Shown caption="keycap, 18" left={574}><Keycap>⌘K</Keycap></Shown>
      </Row>
      <Row name="Agent keys" height={106} nameTop={26.75}>
        <Shown caption="rests" left={0}><AgentKey name="Atlas" /></Shown>
        <Shown caption="works" left={62}><AgentKey name="Forge" state="live" /></Shown>
        <Shown caption="waits" left={124}><AgentKey name="Scout" state="operator" /></Shown>
        <Shown caption="failed" left={186}><AgentKey name="Atlas" state="error" /></Shown>
        <Shown caption="picked" left={255}><AgentKey name="Atlas" picked /></Shown>
        <Shown caption="22, 28, 36" left={324}>
          <AgentKey name="Forge" size={22} />
          <AgentKey name="Forge" />
          <AgentKey name="Forge" size={36} />
        </Shown>
        <Shown caption="same first letter" left={456}>
          <AgentKey name="Atlas" letters="At" />
          <AgentKey name="Arrow" letters="Ar" />
        </Shown>
      </Row>
      <Row name="Lamps" height={77} nameTop={26.75}>
        {LAMPS.map(([state, words, ink, left]) => (
          <span key={state} className={`type-text parts-lamp ${ink}`} style={{ left: `calc(${left} * var(--u))` }}>
            <Lamp state={state} />
            {words}
          </span>
        ))}
      </Row>
      <Row name="Steps" height={158} nameTop={26.75}>
        <Steps className="parts-steps" label="Standing" gap={32} indent={17}>
          <Step state="done">Read the handler</Step>
          <Step state="now" below={<div className="type-mono">npm test -- signup</div>}>Test the limiter</Step>
          <Step state="next">Update the docs</Step>
        </Steps>
        <Steps className="parts-steps-timed" label="Standing, with times" gap={29}>
          <Step state="done" time="58s">Ran the tests</Step>
          <Step state="needs" on="needs your OK">Deploy to staging</Step>
          <Step state="failed" on="new mail, no answer" time="30s">Read</Step>
        </Steps>
        <StepLine className="parts-step-line" steps={['done', 'done', 'now', 'next', 'next']} label="Step 3 of 5" />
      </Row>
      <Row name="Options, toast" height={143} nameTop={26.75}>
        <OptionList label="Which database should search use?" labelWidth={170} className="parts-options">
          <Option number={1} label="Stay on Postgres" recommended description="Nothing new." picked={option === 1} onClick={() => setOption(1)} />
          <Option number={2} label="Add pgvector now" description="An extension." picked={option === 2} onClick={() => setOption(2)} />
        </OptionList>
        <div className="toast surface-float type-text parts-toast text-heading">
          Forgotten.
          <WordButton>Undo</WordButton>
        </div>
      </Row>
      <Row name="Choosing" height={106} nameTop={26.75}>
        <Shown caption="chips, 28" left={0}>
          <ChipButton picked={high} onClick={() => setHigh(!high)}>High</ChipButton>
          <ChipButton>launch</ChipButton>
          <ChipButton dashed>label</ChipButton>
        </Shown>
        <Shown caption="one of a few, 32" left={224}>
          <Choice
            label="When"
            value={days}
            onChange={setDays}
            options={[{ value: 'days', label: 'Days' }, { value: 'interval', label: 'Interval' }, { value: 'once', label: 'Once' }]}
          />
        </Shown>
        <Shown caption="switch, 30 by 18" left={456}>
          <Switch checked={on} onCheckedChange={setOn} aria-label="On" />
          <Switch checked={off} onCheckedChange={setOff} aria-label="Off" />
        </Shown>
      </Row>
      <Row name="Fields" height={194} nameTop={26.75}>
        <Shown caption="at rest" left={0}><Input icon={Search} placeholder="Search" aria-label="Search" className="parts-field" /></Shown>
        <Shown caption="in use" left={234}><Input icon={Search} defaultValue="launch" aria-label="Search, in use" className="parts-field" onChange={nothing} /></Shown>
        <div className="parts-sentence">
          <span className="type-title">
            <SentenceSetting
              label="Agent"
              value={agent}
              onChange={setAgent}
              options={[{ value: 'atlas', label: 'Atlas' }, { value: 'forge', label: 'Forge' }, { value: 'scout', label: 'Scout' }]}
            />
            {' runs it '}
            <SentenceSetting
              label="Days"
              value={when}
              onChange={setWhen}
              options={[{ value: 'weekdays', label: 'weekdays' }, { value: 'every day', label: 'every day' }, { value: 'weekends', label: 'weekends' }]}
            />
          </span>
          <div className="type-mono">in a sentence</div>
        </div>
      </Row>
    </div>
  );
}
