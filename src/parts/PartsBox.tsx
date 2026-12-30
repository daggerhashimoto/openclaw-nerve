import { useMemo, useState, type ReactNode } from 'react';
import { Lamp } from '@/components/ui/Lamp';
import { WordButton } from '@/components/ui/WordButton';
import { CommandOk } from '@/features/approvals/ApprovalControls';
import type { ExecApproval } from '@/features/attention/execApprovals';
import { BetterCard } from '@/features/chat/better/BetterCard';
import type { BetterRun } from '@/features/chat/better/store';
import { AttachedFiles } from '@/features/chat/box/AttachedFiles';
import { BoxRow } from '@/features/chat/box/BoxRow';
import { LiveHorizon } from '@/features/chat/box/LiveHorizon';
import { NeedFrame } from '@/features/chat/box/NeedFrame';
import { FoldedQuestion } from '@/features/chat/box/QuestionNeed';
import { FailedNeed, ReviewNeed } from '@/features/chat/box/RunNeeds';
import { WaitingMessages } from '@/features/chat/box/WaitingMessages';
import '@/features/chat/box/box.css';
import type { StagedAttachment } from '@/features/chat/composerDrafts';
import type { PendingInput } from '@/features/chat/intervention';
import type { Intervention } from '@/features/chat/useIntervention';
import { QuestionForm } from '@/features/questions/QuestionControls';
import { pendingForSession } from '@/features/questions/questionModel';
import { ProvideQuestions, useQuestionsContext } from '@/features/questions/QuestionsContext';
import { useQuestionControl } from '@/features/questions/useQuestionControl';
import { useQuestions } from '@/features/questions/useQuestions';

const CHAT = 'agent:nora:main';
const AGENT = { name: 'Nora', letters: 'N' };
const MINUTE = 60_000;

const PLACE = {
  questionId: 'place', question: 'Where should the backups go?', defaultAnswers: ['Same disk (Recommended)'],
  options: [
    { label: 'Same disk (Recommended)', description: 'Nothing to set up.' },
    { label: 'Another machine', description: 'Safe when the disk fails.' },
    { label: 'Storage in the cloud', description: 'Safe when the house burns down, for a few cents a month.' },
  ],
};
const PARTS = { questionId: 'parts', question: 'What belongs in them?', multiSelect: true, options: [{ label: 'Notes' }, { label: 'Pictures' }, { label: 'Settings' }] };
const KEY = { questionId: 'key', question: 'What is the key for the storage?', isSecret: true, options: [] };

const nothing = () => undefined;
const listen = () => nothing;

/** A store of its own with one request, answered by nobody. */
function Asked({ questions, children }: { questions: object[]; children: ReactNode }) {
  const [record] = useState(() => ({ id: 'q', sessionKey: CHAT, createdAtMs: Date.now(), expiresAtMs: Date.now() + 11.5 * MINUTE, questions }));
  const rpc = useMemo(() => async (method: string) => {
    if (method === 'question.list') return { questions: [record] };
    throw new Error('this page has no gateway');
  }, [record]);
  const api = useQuestions({ rpc, subscribe: listen, connectionState: 'connected', currentSessionKey: CHAT });
  return <ProvideQuestions api={api}>{children}</ProvideQuestions>;
}

function useControl() {
  const questions = useQuestionsContext();
  return useQuestionControl(questions ? pendingForSession(questions.state, CHAT) : []);
}

function Form(props: { stacked?: boolean; print?: boolean }) {
  const control = useControl();
  return control && <QuestionForm control={control} main={false} {...props}><p className="type-title">{control.question.question}</p></QuestionForm>;
}

function Folded() {
  const control = useControl();
  return control && <FoldedQuestion control={control} agent={AGENT} onOpen={nothing} />;
}

const command = (id: string, text: string, more: Partial<ExecApproval> = {}): ExecApproval => ({
  id, command: text, decisions: ['allow-once', 'allow-always', 'deny'], createdAt: 0, ...more,
});
const LONG = Array.from({ length: 24 }, (_, line) => `cp -r folder-${line + 1} /mnt/backup/folder-${line + 1}`).join('\n');

const better = (more: Partial<BetterRun>) => ({ phase: 'running', progress: { tools: [], toolCount: 0, failedCount: 0, done: false }, ...more }) as BetterRun;
const betterActions = { onCancel: nothing, onDismiss: nothing, onApply: nothing, onUndo: nothing };

const waiting = (id: string, preview: string, more: Partial<PendingInput>): PendingInput => ({ id, runId: id, preview, attachments: 0, state: 'queued', tools: [], ...more });
const WAITING: Intervention = {
  rows: [
    waiting('a', 'Leave the pictures of the old phone out', {}),
    waiting('b', 'And tell me how much room is left', { state: 'waiting', now: 'blocked', tools: ['the browser'], attachments: 2 }),
    waiting('c', 'Never mind', { state: 'cancelled' }),
  ],
  canStop: true, notice: 'Stop requested for this reply.', act: nothing, refresh: nothing, hideNotice: nothing, steered: new Set(),
  actions: ({ state }) => (state === 'queued' ? ['steer'] : state === 'cancelled' ? ['dismiss'] : []),
};

const file = (id: string, name: string, more: Partial<StagedAttachment> = {}): StagedAttachment => ({ id, file: new File(['x'.repeat(2048)], name), origin: 'upload', mode: 'gateway_attachment', ...more });
const FILES = [
  file('a', 'holiday.txt'),
  file('b', 'notes.pdf', { stage: 'preparing' }),
  file('c', 'Mobile.png', { stage: 'uploading' }),
  file('d', 'Desktop.png', { stage: 'uploading', uploaded: 64 }),
  file('e', 'report.csv', { stage: 'failed', error: 'Upload failed', source: { file: new File([], 'report.csv') } }),
  file('f', 'a-film-that-is-much-too-large.mov', { stage: 'refused', error: '“a-film-that-is-much-too-large.mov” is larger than 5 MB.' }),
  file('g', 'plan.md'),
];
const SENDING = new Set(['g']);

function Plate({ name, lamp = 'operator', children }: { name: string; lamp?: 'off' | 'operator' | 'error'; children: ReactNode }) {
  return (
    <div className="parts-box">
      <div className="box"><Lamp className="box-lamp" state={lamp} />{children}</div>
      <span className="type-mono">{name}</span>
    </div>
  );
}

/** What can stand in the message box, and the controls for questions and OKs that other pages use too. */
export function PartsBox() {
  return (
    <section className="parts-group" aria-label="Message box">
      <h2 className="type-card">Message box</h2>
      <div className="chat-foot parts-boxes">
        <Asked questions={[PLACE]}><Form print /></Asked>
        <Asked questions={[PARTS, KEY]}><Form stacked /></Asked>
        <Asked questions={[KEY]}><Form /></Asked>
        <Plate name="folded question, Better, what became of a message">
          <Asked questions={[PLACE]}><Folded /></Asked>
          <BetterCard {...betterActions} run={better({ progress: { tools: [{ label: 'Read notes.md', state: 'ok' }, { label: 'Search the chat', state: 'running' }, { label: 'Read todo.md', state: 'failed' }], toolCount: 3, failedCount: 1, done: false } })} />
          <BetterCard {...betterActions} run={better({ phase: 'done', needsApply: true })} />
          <BetterCard {...betterActions} run={better({ phase: 'error', error: 'The helper did not answer.' })} />
          <BoxRow role="status" tone="waiting" mark={<Lamp state="operator" />} actions={<WordButton>I checked chat</WordButton>}>Delivery unknown · Check chat before resending</BoxRow>
          <BoxRow tone="failed" mark={<Lamp state="error" />}>You are offline. This message was not sent.</BoxRow>
          <BoxRow mark={<Lamp state="off" />} actions={<><WordButton tone="ink">Use for this question</WordButton><WordButton>Write an answer instead</WordButton></>}>The question changed. Your draft is still here.</BoxRow>
        </Plate>
        <Plate name="command with a warning, and a long one">
          <NeedFrame state="operator" title="Nora wants to run a command"><CommandOk approval={command('a', 'rm -r old-backups', { warning: 'It cannot be undone.' })} onDecide={nothing} main={false} /></NeedFrame>
          <NeedFrame state="operator" title="Nora wants to run a command"><CommandOk approval={command('b', LONG, { cwd: '/home/nora', host: 'gateway' })} onDecide={nothing} error="The command still waits: timeout" /></NeedFrame>
        </Plate>
        <div className="parts-horizon">
          <LiveHorizon />
          <Plate name="working, messages that wait, files" lamp="off">
            <WaitingMessages value={WAITING} />
            <AttachedFiles items={FILES} sendingIds={SENDING} onRemove={nothing} onRetry={nothing} onPreviewFailed={nothing} />
          </Plate>
        </div>
        <Plate name="to review">
          <ReviewNeed review={{ id: 't', words: 'Two files changed, and the backup runs in a minute.', approve: nothing, sendBack: async () => true }} />
        </Plate>
        <Plate name="failed" lamp="error">
          <FailedNeed onLeave={nothing} failure={{ what: 'Backup', reason: 'The disk is full', again: { label: 'Run', press: async () => 'The run did not start. Nothing was changed.' }, see: { label: 'See the cron', press: nothing }, dismiss: nothing }} />
        </Plate>
      </div>
    </section>
  );
}
