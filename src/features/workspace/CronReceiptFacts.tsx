import { deliveryOf, executionOf, type CronReceipt } from './cronReceipts';

/** Gateway completion can include required delivery. It is not the execution status. */
export function CronReceiptFacts({ run }: { run: CronReceipt }) {
  const outcome = run.result?.outcome.replaceAll('_', ' ');
  const reported = outcome ?? (run.summary && !run.manual ? 'summary only' : undefined);
  return (
    <div className="min-w-0 break-words text-[0.8rem] leading-5 text-muted-foreground">
      {run.manual && <div>Manual record</div>}
      <div>Execution: <span className="text-foreground">{executionOf(run)}</span>
        {run.triggerFired !== undefined && (run.triggerFired ? ' · Trigger fired' : ' · Trigger did not fire')}
      </div>
      <div>Result: {reported ? `Reported ${reported} · unverified` : 'Unknown'}</div>
      {run.result?.summary && run.result.summary !== run.summary && <div className="text-foreground">{run.result.summary}</div>}
      <div>{run.manual ? 'Delivery' : 'Scheduler delivery'}: {deliveryOf(run)}</div>
      {run.deliverySuppressionReason && <div>Suppression: {run.deliverySuppressionReason}</div>}
      {run.deliveryError && <div className="text-destructive">Delivery error: {run.deliveryError}</div>}
      {run.completionStatus && <div>Overall completion: {run.completionStatus}</div>}
    </div>
  );
}
