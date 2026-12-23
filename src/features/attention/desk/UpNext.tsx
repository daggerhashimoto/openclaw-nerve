import { useMemo } from 'react';
import { Plus } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { WordButton } from '@/components/ui/WordButton';
import { upNext } from '@/features/workspace/crons/upNext';
import type { CronJob } from '@/features/workspace/hooks/useCrons';
import { readerTimeZone } from '@/features/workspace/schedule';
import { useGatewayLacks } from '@/lib/gatewayMethods';
import { useDeskEnv } from './deskEnv';

const COUNT = 3;

interface UpNextProps {
  crons: readonly CronJob[];
  now: number;
  /** The crons were read. Until then nothing is said about what comes. */
  known: boolean;
}

/** The next three runs of crons that are on. A press opens the cron's page. */
export function UpNext({ crons, now, known }: UpNextProps) {
  const { onOpen } = useDeskEnv();
  const next = useMemo(() => upNext(crons, now, readerTimeZone(), COUNT), [crons, now]);
  return (
    <section aria-labelledby="desk-next-title" className="desk-section" data-testid="desk-up-next">
      <h2 id="desk-next-title" className="type-card">Up next</h2>
      {next.length > 0 ? (
        <ul>
          {next.map(({ id, name, when, often }) => (
            <li key={id}>
              <button type="button" className="desk-line desk-next" onClick={() => onOpen({ type: 'cron', id })}>
                <span className="desk-next-time type-mono">{when}</span>
                <span className="desk-line-title">{name}</span>
                <span className="type-small whitespace-nowrap">{often}</span>
              </button>
            </li>
          ))}
        </ul>
      ) : known && <p className="desk-none type-small">No cron is due.</p>}
    </section>
  );
}

/** Both open Chat with the Crons panel: the first at a new cron, the second at the list. */
export function CronLinks({ off }: { off: boolean }) {
  const { onOpen } = useDeskEnv();
  const cannotAdd = useGatewayLacks('cron.add');
  if (off) return null;
  return (
    <>
      {!cannotAdd && <Button size="row" onClick={() => onOpen({ type: 'cron', id: 'new' })}><Plus aria-hidden="true" />New cron</Button>}
      <WordButton onClick={() => onOpen({ type: 'source', source: 'crons' })}>All crons</WordButton>
    </>
  );
}
