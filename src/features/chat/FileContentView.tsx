import { useMemo, useState } from 'react';
import { sanitizeHtml } from '@/lib/sanitize';
import { detectLanguage, highlightCodeLines } from '@/lib/highlight';
import { CodeWell } from './CodeWell';

interface FileContentViewProps {
  content: string;
  filePath: string;
}

const MOST_LINES = 60;
const WORTH_HIDING = 10;

/** What an agent wrote into a file, whole. */
export function FileContentView({ content, filePath }: FileContentViewProps) {
  const lines = useMemo(() => highlightCodeLines(content, detectLanguage(filePath)), [content, filePath]);
  const [whole, setWhole] = useState(lines.length <= MOST_LINES + WORTH_HIDING);

  return (
    <CodeWell title={filePath} side={lines.length === 1 ? '1 line' : `${lines.length} lines`} label={`Contents of ${filePath || 'a file'}`}>
      {(whole ? lines : lines.slice(0, MOST_LINES)).map((html, i) => (
        <span key={i} className="well-line hljs" dangerouslySetInnerHTML={{ __html: sanitizeHtml(html) || '&nbsp;' }} />
      ))}
      {!whole && (
        <button type="button" className="well-line well-skip" onClick={() => setWhole(true)}>
          Show all {lines.length} lines
        </button>
      )}
    </CodeWell>
  );
}
