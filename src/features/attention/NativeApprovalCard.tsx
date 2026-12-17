import { useLayoutEffect, useRef, useState } from 'react';
import { useGateway } from '@/contexts/GatewayContext';
import { readOnlineStatus } from '@/pwa/online';
import { describeScope, pluginReview, type NativeApproval, type PluginReview } from './nativeApproval';
import { OUTLINE_BUTTON } from './actionStyles';

/** Changing the source, session, allowed decisions, or any displayed text invalidates the review. */
export function NativeApprovalCard({ row, reload }: { row: NativeApproval; reload: () => void }) {
  const { connectionEpoch, methods } = useGateway();
  const supported = !!methods?.has('approval.get') && methods.has('plugin.approval.resolve');
  return <Review key={JSON.stringify([connectionEpoch, row, supported])} row={row} reload={reload} supported={supported} />;
}

function Review({ row, reload, supported }: { row: NativeApproval; reload: () => void; supported: boolean }) {
  const { rpc, connectionState, nativeAttention } = useGateway();
  const [review, setReview] = useState<PluginReview | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const [sent, setSent] = useState(false);
  const pending = useRef(false);
  const current = useRef(false);
  useLayoutEffect(() => {
    current.current = true;
    return () => { current.current = false; };
  }, []);
  if (connectionState !== 'connected' || !nativeAttention?.approvals) return null;
  const link = nativeAttention.controlUi;
  const canReview = supported && row.reviewable && row.source === 'plugin';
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
      setError(true);
      reload();
    } finally {
      pending.current = false;
      if (current.current) setBusy(false);
    }
  }
  return (
    <article className="attention-card flex min-w-0 flex-col gap-2 p-3 text-sm [overflow-wrap:anywhere]">
      <p className="text-xs text-muted-foreground">
        {row.source === 'plugin' ? `Plugin · ${row.pluginId ?? 'Unknown'} · ${row.severity}` : 'OpenClaw system change'}
        {row.toolName && ` · ${row.toolName}`}{row.agentId && ` · ${row.agentId}`}
      </p>
      <h3 className="font-semibold">{row.title}</h3>
      {row.sessionKey && <p className="break-all font-mono text-xs">{row.sessionKey}</p>}
      <p className="whitespace-pre-wrap">{row.description}</p>
      {row.scope && <p className="whitespace-pre-wrap rounded border border-border p-2">{describeScope(row.scope)}</p>}
      {row.detail && <p className="whitespace-pre-wrap">{row.detail}</p>}
      {error && <p role="alert">Review unavailable or changed. Check the current request in OpenClaw.</p>}
      {sent ? <p role="status">Decision sent. Checking pending requests…</p> : !canReview || error ? (
        link ? <a className="inline-flex min-h-[44px] items-center underline" target="_blank" rel="noopener noreferrer"
          href={link.replace(/\/$/, '') + '/approve/' + encodeURIComponent(row.id)}>Review in OpenClaw Control UI</a>
          : <p>Read only. Review in your authorized OpenClaw Control UI.</p>
      ) : !review ? (
        <button type="button" className={OUTLINE_BUTTON + ' min-h-[44px]'} disabled={busy} onClick={() => void check()}>Review plugin request</button>
      ) : (
        <>
          {review.evidence && <pre className="whitespace-pre-wrap break-all text-xs">{review.evidence}</pre>}
          <div className="flex flex-wrap gap-2">
            {review.allowOnce && <button type="button" className={OUTLINE_BUTTON + ' min-h-[44px]'} disabled={busy} onClick={() => void check('allow-once')}>Allow once</button>}
            {review.deny && <button type="button" className={OUTLINE_BUTTON + ' min-h-[44px]'} disabled={busy} onClick={() => void check('deny')}>Deny</button>}
          </div>
        </>
      )}
    </article>
  );
}
