import { levelTextClass, levelWord, resourceLevel } from './format';
import { PERFORMANCE_POLL_FACTOR, READOUT_POLL_MS, useSystemResources } from './systemResourcesStore';

interface HostReadoutProps {
  /** Opens Settings on the Host tab. */
  onOpen: () => void;
  performanceMode?: boolean;
}

/**
 * The compact status bar readout, `CPU 23% · RAM 61% · Disk 48%`. It reads only
 * while it is mounted, which the status bar does only when the Appearance toggle is
 * on. A figure turns the operator colour from 85% and red from 95%, with the state
 * in words beside it. Nothing alerts. When the last poll failed the numbers stay, dimmed
 * and said to be the last reading, so they are not taken for current ones.
 */
export function HostReadout({ onOpen, performanceMode = false }: HostReadoutProps) {
  const { summary, error } = useSystemResources(false, performanceMode ? READOUT_POLL_MS * PERFORMANCE_POLL_FACTOR : READOUT_POLL_MS);
  if (!summary) return null;

  const parts = [
    { key: 'cpu', label: 'CPU', spoken: 'CPU', percent: summary.cpuPercent },
    { key: 'ram', label: 'RAM', spoken: 'memory', percent: summary.memoryPercent },
    { key: 'disk', label: 'Disk', spoken: 'disk', percent: summary.disk?.percent ?? null },
  ].filter((part): part is typeof part & { percent: number } => part.percent !== null);
  if (parts.length === 0) return null;

  const spoken = parts.map((p) => {
    const word = levelWord(resourceLevel(p.percent));
    return `${p.spoken} ${Math.round(p.percent)} percent${word ? `, ${word}` : ''}`;
  }).join(', ');
  const diskNote = summary.disk ? ` Disk is ${summary.disk.mount}.` : '';
  const stale = error;

  return (
    <button
      type="button"
      onClick={onOpen}
      title={`${spoken}.${diskNote}${stale ? ' Last reading, update failed.' : ''} Click for host details.`}
      aria-label={`System resources${stale ? ' (last reading, update failed)' : ''}: ${spoken}. Open host details.`}
      className={`reach focus-inside inline-flex shrink-0 cursor-pointer items-center gap-[1.0667rem] rounded-[0.2667rem] hover:text-heading max-sm:hidden${stale ? ' opacity-70' : ''}`}
    >
      {parts.map((part) => {
        const level = resourceLevel(part.percent);
        const word = levelWord(level);
        return (
          <span key={part.key} className={level === 'ok' || stale ? undefined : levelTextClass(level)}>
            {part.label} <span className="font-mono text-[0.8rem] tabular">{Math.round(part.percent)}%</span>
            {word && ` ${word}`}
          </span>
        );
      })}
    </button>
  );
}
