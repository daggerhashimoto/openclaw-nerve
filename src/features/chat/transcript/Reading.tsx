import { lazy, Suspense } from 'react';
import { useAgents } from '@/features/sessions/useAgents';
import { useSkills } from '@/features/workspace/hooks/useSkills';
import { useTranscriptEnv } from './env';

// The renderer brings the highlighter and the formulas, so it loads with the first message
const MarkdownRenderer = lazy(() => import('@/features/markdown/MarkdownRenderer').then((module) => ({ default: module.MarkdownRenderer })));

interface ReadingProps {
  text: string;
  searchQuery?: string;
  /** Pictures are drawn apart from the words of an agent. */
  withoutPictures?: boolean;
  /** Links to pages an agent made can open beside the chat. */
  previews?: boolean;
  /** The words are still coming: the blue block stands at their end. */
  arriving?: boolean;
}

/**
 * A text of the chat, read as Markdown. While the renderer loads the words stand there as written.
 * The agents and the skills of the chat's agent feed the @ and $ reference chips of a text.
 */
export function Reading({ text, searchQuery, withoutPictures = false, previews = false, arriving = false }: ReadingProps) {
  const { onOpenWorkspacePath, pathLinkPrefixes, pathLinkAliases, onOpenBeadId, agentId } = useTranscriptEnv();
  const agents = useAgents();
  // The list is kept per agent and read once, so a chat that never names a skill pays nothing for it.
  const { skills } = useSkills(agentId ?? 'main', { active: Boolean(agentId) });
  return (
    <Suspense fallback={<div data-loading-reply="" className="markdown-content whitespace-pre-wrap">{text}</div>}>
      <MarkdownRenderer
        content={text}
        searchQuery={searchQuery}
        suppressImages={withoutPictures}
        reviewedPreviews={previews}
        arriving={arriving}
        embedGoogleMaps
        onOpenWorkspacePath={onOpenWorkspacePath}
        pathLinkPrefixes={pathLinkPrefixes}
        pathLinkAliases={pathLinkAliases}
        onOpenBeadId={onOpenBeadId}
        mentionAgents={agents}
        skills={skills}
      />
    </Suspense>
  );
}
