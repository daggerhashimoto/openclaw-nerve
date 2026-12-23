import { Step, Steps } from '@/components/ui/Steps';
import type { CronRunEntry } from '../cronReceipts';
import { runSteps, type StepContext } from './cronRun';

/** What happened in a run, step by step, in words that name who says it. */
export function RunSteps({ run, context }: { run: CronRunEntry; context: StepContext }) {
  return (
    <Steps label="What happened" indent={15}>
      {runSteps(run, context).map((step, index) => <Step key={index} state={step.state} time={step.time}>{step.words}</Step>)}
    </Steps>
  );
}
