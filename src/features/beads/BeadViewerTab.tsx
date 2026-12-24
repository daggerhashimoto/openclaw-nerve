import { lazy, Suspense, useCallback, useId, type ReactNode } from 'react';
import { ArrowUpRight } from 'lucide-react';
import { Lamp } from '@/components/ui/Lamp';
import { LoadingStatus } from '@/components/ui/LoadingStatus';
import { formatClock, formatDate } from '@/lib/timeWords';
import { capitalized } from '@/lib/text/lists';
import './bead.css';
import { useBeadDetail } from './useBeadDetail';
import type { BeadLinkTarget } from './links';

const MarkdownRenderer = lazy(() =>
  import('@/features/markdown/MarkdownRenderer').then((module) => ({
    default: module.MarkdownRenderer,
  })),
);

interface BeadViewerTabProps {
  beadTarget: BeadLinkTarget;
  onOpenBeadId?: (target: BeadLinkTarget) => void;
  onOpenWorkspacePath?: (path: string, basePath?: string) => void | Promise<void>;
  pathLinkPrefixes?: string[];
  pathLinkAliases?: Record<string, string>;
}

/** "23 November, 10:00", or the text itself when it is no time. */
function when(value: string): string {
  const at = new Date(value).getTime();
  return Number.isNaN(at) ? value : `${formatDate(at, Date.now())}, ${formatClock(at)}`;
}

/** What bd calls a state, in words: "in_progress" reads "in progress". */
const plain = (value: string) => value.replace(/[_-]+/g, ' ');

/** A part of the page: its name in the margin, what it holds beside it. */
function BeadPart({ name, children }: { name: string; children: ReactNode }) {
  const id = useId();
  return (
    <section className="bead-part" aria-labelledby={id}>
      <h2 id={id} className="type-card">{name}</h2>
      <div className="min-w-0">{children}</div>
    </section>
  );
}

function BeadLink({ title, note, onOpen }: { title: string; note: ReactNode; onOpen?: () => void }) {
  return (
    <button type="button" className="bead-link focus-inside" onClick={onOpen} disabled={!onOpen}>
      <span className="min-w-0 flex-1">
        <span className="type-text block truncate text-heading">{title}</span>
        <span className="type-small block truncate">{note}</span>
      </span>
      <ArrowUpRight aria-hidden="true" />
    </button>
  );
}

function RelationList({
  title,
  items,
  onOpenBeadId,
}: {
  title: string;
  items: Array<{ id: string; title: string | null; status: string | null; dependencyType: string | null }>;
  onOpenBeadId?: (target: BeadLinkTarget) => void;
}) {
  if (items.length === 0) return null;

  return (
    <BeadPart name={title}>
      {items.map((item) => (
        <BeadLink
          key={item.id}
          title={item.title || item.id}
          note={<><span className="type-mono">{item.id}</span>{[item.status, item.dependencyType].map((word) => word && `, ${plain(word)}`)}</>}
          onOpen={onOpenBeadId && (() => onOpenBeadId({ beadId: item.id }))}
        />
      ))}
    </BeadPart>
  );
}

export function BeadViewerTab({ beadTarget, onOpenBeadId, onOpenWorkspacePath, pathLinkPrefixes, pathLinkAliases }: BeadViewerTabProps) {
  const { bead, loading, error } = useBeadDetail(beadTarget);
  const linkedPlan = bead?.linkedPlan ?? null;

  const openBeadWithContext = useCallback((target: BeadLinkTarget) => {
    if (!onOpenBeadId) return;
    return onOpenBeadId({
      beadId: target.beadId,
      explicitTargetPath: target.explicitTargetPath ?? beadTarget.explicitTargetPath,
      currentDocumentPath: target.currentDocumentPath ?? beadTarget.currentDocumentPath,
      workspaceAgentId: target.workspaceAgentId ?? beadTarget.workspaceAgentId,
    });
  }, [beadTarget.currentDocumentPath, beadTarget.explicitTargetPath, beadTarget.workspaceAgentId, onOpenBeadId]);

  const openLinkedPlan = useCallback(async () => {
    if (!onOpenWorkspacePath || !linkedPlan) return;
    const planPath = linkedPlan.workspacePath ?? linkedPlan.path;
    await onOpenWorkspacePath(planPath);
  }, [linkedPlan, onOpenWorkspacePath]);

  if (loading) {
    return <LoadingStatus label="Loading the bead" fill />;
  }

  if (error || !bead) {
    return (
      <div className="bead-title" role="alert">
        <h1 className="type-title flex items-baseline gap-[0.7333rem]"><Lamp state="error" />Bead {beadTarget.beadId} did not load</h1>
        <p className="type-small">{error || 'Nerve gave no reason.'}</p>
      </div>
    );
  }

  const facts = [
    bead.issueType && capitalized(plain(bead.issueType)),
    bead.priority !== null && `priority ${bead.priority}`,
    bead.owner && `owned by ${bead.owner}`,
    bead.updatedAt && `changed ${when(bead.updatedAt)}`,
    bead.closedAt && `closed ${when(bead.closedAt)}`,
  ].filter(Boolean).join(', ');

  return (
    <div className="bead-page">
      <header className="bead-title">
        <p className="type-small"><span className="type-mono">{bead.id}</span>{bead.status && `, ${plain(bead.status)}`}</p>
        <h1 className="type-heading text-balance">{bead.title}</h1>
        {facts && <p className="type-small">{capitalized(facts)}</p>}
      </header>

      {bead.notes && (
        <BeadPart name="Notes">
          <Suspense fallback={<LoadingStatus label="Loading the notes" />}>
            <MarkdownRenderer
              content={bead.notes}
              currentDocumentPath={beadTarget.currentDocumentPath}
              workspaceAgentId={beadTarget.workspaceAgentId}
              onOpenBeadId={openBeadWithContext}
              onOpenWorkspacePath={onOpenWorkspacePath}
              pathLinkPrefixes={pathLinkPrefixes}
              pathLinkAliases={pathLinkAliases}
            />
          </Suspense>
        </BeadPart>
      )}

      {bead.closeReason && <BeadPart name="Closed because"><p className="type-reading">{bead.closeReason}</p></BeadPart>}

      {bead.linkedPlan && (
        <BeadPart name="Plan">
          <BeadLink
            title={bead.linkedPlan.title}
            note={<><span className="type-mono">{bead.linkedPlan.path}</span>{bead.linkedPlan.status && `, ${plain(bead.linkedPlan.status)}`}{bead.linkedPlan.archived && ', archived'}</>}
            onOpen={onOpenWorkspacePath && (() => {
              void openLinkedPlan().catch((error) => {
                console.error('Failed to open linked plan:', error);
              });
            })}
          />
        </BeadPart>
      )}

      <RelationList title="Waits for" items={bead.dependencies} onOpenBeadId={openBeadWithContext} />
      <RelationList title="Needed by" items={bead.dependents} onOpenBeadId={openBeadWithContext} />
    </div>
  );
}
