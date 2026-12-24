import { useLayoutEffect, useRef, useState } from 'react';
import { useGateway } from '@/contexts/GatewayContext';
import { pluginReview, type NativeApproval, type PluginReview } from '@/features/attention/nativeApproval';
import { readOnlineStatus } from '@/pwa/online';

export interface PluginControl {
  /** False without the connection or the right to see it: then nothing of it may show. */
  visible: boolean;
  /** Whether it can be decided here at all. Without that, `link` leads to where it can. */
  canReview: boolean;
  /** What the gateway showed on the first press. Only then may it be allowed. */
  review: PluginReview | null;
  busy: boolean;
  /** The review could not be had, or says something else now. */
  changed: boolean;
  sent: boolean;
  /** Where OpenClaw's own Control UI shows this request. */
  link?: string;
  look: () => void;
  decide: (decision: 'allow-once' | 'deny') => void;
}

/** Everything that, when it changes, makes a review worthless. The component that uses the hook takes it as its key. */
export function usePluginReviewKey(row: NativeApproval): string {
  const { connectionEpoch, methods } = useGateway();
  return JSON.stringify([connectionEpoch, row, canDecide(methods)]);
}

/** What a press on it does now, for `data-stands`: once it was reviewed, Allow once stands where Review was. */
export function pluginStands(row: NativeApproval, { review }: Pick<PluginControl, 'review'>): string {
  return `plugin ${row.id}${review ? ' reviewed' : ''}`;
}

function canDecide(methods: ReturnType<typeof useGateway>['methods']): boolean {
  return Boolean(methods?.has('approval.get') && methods.has('plugin.approval.resolve'));
}

/** A plugin's request: read the exact evidence first, and again before the one decision goes out. */
export function usePluginReview(row: NativeApproval, reload: () => void): PluginControl {
  const { rpc, connectionState, nativeAttention, methods } = useGateway();
  const [review, setReview] = useState<PluginReview | null>(null);
  const [busy, setBusy] = useState(false);
  const [changed, setChanged] = useState(false);
  const [sent, setSent] = useState(false);
  const pending = useRef(false);
  const current = useRef(false);
  useLayoutEffect(() => {
    current.current = true;
    return () => { current.current = false; };
  }, []);
  const canReview = canDecide(methods) && row.reviewable && row.source === 'plugin';
  const available = () => current.current && document.visibilityState !== 'hidden' && readOnlineStatus() && row.expires > Date.now();

  async function check(decision?: 'allow-once' | 'deny') {
    if (!available() || !canReview || pending.current || sent) return;
    pending.current = true;
    setBusy(true);
    try {
      const raw = await rpc('approval.get', { id: row.id, includeReviewEvidence: true });
      if (!available()) return;
      const next = pluginReview(row, raw, Date.now());
      if (!next) throw new Error();
      if (!decision) {
        setReview(next);
        return;
      }
      if (!review || JSON.stringify(next) !== JSON.stringify(review) ||
          !(decision === 'allow-once' ? next.allowOnce : next.deny)) throw new Error();
      // Do not infer success from a lost reply, or retry a mutation during recovery.
      const result = await rpc('plugin.approval.resolve', { id: row.id, decision }) as { ok?: unknown } | null;
      if (!current.current) return;
      if (result?.ok !== true) throw new Error();
      setSent(true);
      reload();
    } catch {
      if (!current.current) return;
      setReview(null);
      setChanged(true);
      reload();
    } finally {
      pending.current = false;
      if (current.current) setBusy(false);
    }
  }

  const controlUi = nativeAttention?.controlUi;
  return {
    visible: connectionState === 'connected' && Boolean(nativeAttention?.approvals),
    canReview, review, busy, changed, sent,
    link: controlUi ? `${controlUi.replace(/\/$/, '')}/approve/${encodeURIComponent(row.id)}` : undefined,
    look: () => void check(),
    decide: (decision) => void check(decision),
  };
}
