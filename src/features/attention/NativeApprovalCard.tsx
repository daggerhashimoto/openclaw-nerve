import { usePluginReview, usePluginReviewKey } from '@/features/approvals/usePluginReview';
import { describeScope, type NativeApproval } from './nativeApproval';
import { OUTLINE_BUTTON } from './actionStyles';

/** Changing the source, session, allowed decisions, or any displayed text invalidates the review. */
export function NativeApprovalCard({ row, reload }: { row: NativeApproval; reload: () => void }) {
  return <Review key={usePluginReviewKey(row)} row={row} reload={reload} />;
}

function Review({ row, reload }: { row: NativeApproval; reload: () => void }) {
  const { visible, canReview, review, busy, changed, sent, link, look, decide } = usePluginReview(row, reload);
  if (!visible) return null;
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
      {changed && <p role="alert">Review unavailable or changed. Check the current request in OpenClaw.</p>}
      {sent ? <p role="status">Decision sent. Checking pending requests…</p> : !canReview || changed ? (
        link ? <a className="inline-flex min-h-[44px] items-center underline" target="_blank" rel="noopener noreferrer" href={link}>Review in OpenClaw Control UI</a>
          : <p>Read only. Review in your authorized OpenClaw Control UI.</p>
      ) : !review ? (
        <button type="button" className={OUTLINE_BUTTON + ' min-h-[44px]'} disabled={busy} onClick={() => look()}>Review plugin request</button>
      ) : (
        <>
          {review.evidence && <pre className="whitespace-pre-wrap break-all text-xs">{review.evidence}</pre>}
          <div className="flex flex-wrap gap-2">
            {review.allowOnce && <button type="button" className={OUTLINE_BUTTON + ' min-h-[44px]'} disabled={busy} onClick={() => decide('allow-once')}>Allow once</button>}
            {review.deny && <button type="button" className={OUTLINE_BUTTON + ' min-h-[44px]'} disabled={busy} onClick={() => decide('deny')}>Deny</button>}
          </div>
        </>
      )}
    </article>
  );
}
