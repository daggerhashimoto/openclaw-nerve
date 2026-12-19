import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';

const allowed = ['p', 'strong', 'em', 'del', 'code', 'pre', 'a', 'ul', 'ol', 'li', 'br', 'blockquote'];

export default function ProgressNote({ text }: { text: string }) {
  return (
    <ReactMarkdown skipHtml remarkPlugins={[remarkGfm]} allowedElements={allowed} unwrapDisallowed
      components={{
        a: ({ href, children }) => href && /^https?:\/\//i.test(href)
          ? <a href={href} target="_blank" rel="noopener noreferrer" className="underline underline-offset-2">{children}</a>
          : <>{children}</>,
      }}>
      {text}
    </ReactMarkdown>
  );
}
