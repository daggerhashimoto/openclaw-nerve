import { useEffect, useRef, useState } from 'react';
import { useGateway } from '@/contexts/GatewayContext';
import type { WorkingSlot } from './buildWorkingSlots';

interface Plan {
  revision: number;
  markdown?: string;
  steps: { step: string; status: 'pending' | 'in_progress' | 'completed' }[];
  expiresAt?: number;
}

function parsePlan(value: unknown, key: string): Plan | null {
  const card = value as (Plan & { sessionKey: string }) | null;
  if (!card || card.sessionKey !== key || !Number.isSafeInteger(card.revision) || card.revision < 1) return null;
  const markdown = typeof card.markdown === 'string' ? card.markdown.trim() : '';
  const steps = Array.isArray(card.steps) ? card.steps.slice(0, 50).filter(row =>
    typeof row?.step === 'string' && row.step.trim() && ['pending', 'in_progress', 'completed'].includes(row.status)) : [];
  if (!markdown && !steps.length) return null;
  return { revision: card.revision, markdown, steps, expiresAt: card.expiresAt };
}

/** The key includes both socket and session incarnations; an old read cannot paint its successor. */
export function SlotProgress({ slot }: { slot: WorkingSlot }) {
  const target = slot.progress;
  if (!target || !slot.sessionKey) return null;
  return <PlanDetails key={JSON.stringify([target.epoch, slot.sessionKey, target.sessionId])}
    sessionKey={slot.sessionKey} refresh={target.refresh} />;
}

function PlanDetails({ sessionKey, refresh }: { sessionKey: string; refresh: number }) {
  const { rpc, subscribe } = useGateway();
  const revision = useRef(0);
  const [plan, setPlan] = useState<Plan | null>(null);

  useEffect(() => {
    let closed = false;
    let sequence = 0;
    function show(next: Plan | null) {
      const expired = next?.expiresAt !== undefined && !(Number.isFinite(next.expiresAt) && next.expiresAt > Date.now());
      setPlan(expired ? null : next);
    }
    async function read() {
      const request = ++sequence;
      if (document.visibilityState === 'hidden') return;
      try {
        const result = await rpc('progressCard.get', { sessionKey }) as { card?: unknown } | null;
        if (closed || sequence !== request) return;
        const next = parsePlan(result?.card, sessionKey);
        if (!next) {
          revision.current = 0;
          show(null);
        } else if (next.revision >= revision.current) {
          revision.current = next.revision;
          show(next);
        }
      } catch {
        if (!closed && sequence === request) show(null);
      }
    }
    const off = subscribe(msg => {
      if (msg.event !== 'progressCard.changed') return;
      const change = msg.payload as { sessionKey?: unknown; revision?: unknown } | null;
      if (change?.sessionKey !== sessionKey) return;
      if (change.revision === null) {
        revision.current = 0;
        show(null);
      } else if (typeof change.revision === 'number' && Number.isSafeInteger(change.revision) && change.revision > revision.current) {
        revision.current = change.revision;
      } else return;
      void read();
    });
    const resume = () => { if (document.visibilityState === 'visible') void read(); };
    document.addEventListener('visibilitychange', resume);
    void read();
    return () => {
      closed = true;
      off();
      document.removeEventListener('visibilitychange', resume);
    };
  }, [rpc, subscribe, sessionKey, refresh]);

  // The deadline belongs to the plan on screen, not to the read that brought it: a refresh keeps it.
  const expiresAt = plan?.expiresAt;
  useEffect(() => {
    if (expiresAt === undefined) return;
    let timer: ReturnType<typeof setTimeout>;
    const wait = () => {
      timer = setTimeout(() => {
        if (expiresAt > Date.now()) wait();
        else setPlan(null);
      }, Math.min(Math.max(0, expiresAt - Date.now()), 2_147_000_000));
    };
    wait();
    return () => clearTimeout(timer);
  }, [expiresAt]);

  if (!plan) return null;
  const done = plan.steps.filter(row => row.status === 'completed').length;
  const step = plan.steps.find(row => row.status === 'in_progress') ?? plan.steps.find(row => row.status === 'pending');
  return (
    <details className="min-w-0 break-words text-[0.867rem] text-muted-foreground">
      <summary className="min-h-[44px] cursor-pointer py-2.5 leading-snug [overflow-wrap:anywhere]">
        Agent plan{plan.steps.length ? ` · ${done}/${plan.steps.length}` : ''} · {(step?.step || plan.markdown || 'All steps marked complete').slice(0, 120)}
      </summary>
      <div className="mt-1 max-h-56 overflow-y-auto whitespace-pre-wrap rounded border border-border p-2">
        {plan.markdown}
        {plan.steps.map(({ step, status }, index) =>
          <div key={index}>{status === 'completed' ? '✓' : status === 'in_progress' ? '→' : '○'} {step}</div>)}
      </div>
    </details>
  );
}
