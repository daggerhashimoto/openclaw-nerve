/**
 * The Markdown of a note: bold, code and links in a line, and the lists, tables, code and quotes that
 * stand under one or by themselves. Searched words are marked wherever they show, also in code and links.
 *
 * It comes in a file of its own (`loadNotesMarkdown.ts`). A line without any signs does not need it.
 */

import { memo, useMemo, type ComponentProps } from 'react';
import ReactMarkdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { piecesOf } from './noteText';

interface HastNode {
  type: string;
  value?: string;
  tagName?: string;
  properties?: Record<string, unknown>;
  children?: HastNode[];
}

/** Puts a mark around the searched words of every text. */
function markWords({ words }: { words: readonly string[] }) {
  const visit = (node: HastNode) => {
    node.children = node.children?.flatMap((child): HastNode[] => {
      if (child.type !== 'text') {
        visit(child);
        return [child];
      }
      return piecesOf(child.value ?? '', words).map(({ text, marked }) => {
        const value: HastNode = { type: 'text', value: text };
        return marked ? { type: 'element', tagName: 'mark', properties: {}, children: [value] } : value;
      });
    });
  };
  return visit;
}

const REMARK = [remarkGfm];
/** An address of its own: a scheme, or a host. Anything else is a path in the workspace. */
const OUTSIDE = /^(?:[a-z][a-z\d+.-]*:|\/\/)/i;

export interface NotesMarkdownProps {
  content: string;
  words: readonly string[];
  /** The words of one line, to stand inside another element. */
  inline?: boolean;
  /** Opens a path of the agent's workspace. Without it a path is only words. */
  onOpenPath?: (path: string) => void;
}

function NotesMarkdownInner({ content, words, inline = false, onOpenPath }: NotesMarkdownProps) {
  const rehype = useMemo(() => (words.length === 0 ? [] : [[markWords, { words }] as [typeof markWords, { words: readonly string[] }]]), [words]);
  const components = useMemo<Components>(() => ({
    ...(inline ? { p: ({ children }: ComponentProps<'p'>) => <>{children}</> } : {}),
    a: ({ href, children }) => {
      if (!href || href.startsWith('#')) return <span>{children}</span>;
      if (OUTSIDE.test(href)) return <a href={href} target="_blank" rel="noopener noreferrer">{children}</a>;
      if (!onOpenPath) return <span>{children}</span>;
      return (
        <a
          href={href}
          onClick={(event) => {
            event.preventDefault();
            let path = href.split('#')[0];
            try {
              path = decodeURIComponent(path);
            } catch {
              /* It is a path with a percent sign */
            }
            onOpenPath(path);
          }}
        >
          {children}
        </a>
      );
    },
    // A picture would load from wherever the note says. Its words are what the note tells.
    img: ({ alt }) => <span>{alt}</span>,
    pre: ({ children }) => <pre className="surface-code" tabIndex={0}>{children}</pre>,
    table: ({ children }: ComponentProps<'table'>) => <div className="table-frame"><table className="table">{children}</table></div>,
  }), [inline, onOpenPath]);
  return <ReactMarkdown remarkPlugins={REMARK} rehypePlugins={rehype} components={components}>{content}</ReactMarkdown>;
}

export const NotesMarkdown = memo(NotesMarkdownInner);
