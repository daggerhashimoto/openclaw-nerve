import React, { useId, useRef, useState } from 'react';
import { ChevronDown } from 'lucide-react';
import {
  barsFillPercent,
  formatBarsValue,
  type BarsColor,
  type BarsColorToken,
  type BarsSpec,
} from './barsSpec';

/** Theme tokens a bar may name, mapped to the CSS variables the themes define. */
const TOKEN_FILLS: Record<BarsColorToken, string> = {
  accent: 'var(--color-live)',
  'chart-1': 'var(--color-chart-1)',
  'chart-2': 'var(--color-chart-2)',
  'chart-3': 'var(--color-chart-3)',
  'chart-4': 'var(--color-chart-4)',
  'chart-5': 'var(--color-chart-5)',
  muted: 'var(--color-muted-foreground)',
};

/**
 * The only colour strings that reach a style attribute: a validated hex literal,
 * or one of the fixed variables above. The parser has already dropped the rest.
 */
function fillColor(color: BarsColor | undefined): string | undefined {
  if (!color) return undefined;
  return color.kind === 'hex' ? color.value : TOKEN_FILLS[color.value];
}

interface BarsBlockProps {
  spec: BarsSpec;
  /** Renders the text of a label, title, note or source (search highlighting in chat). */
  renderText?: (text: string) => React.ReactNode;
}

/** "Power Brands +1": the first source, and how many more. */
function sourceChipLabel(sources: BarsSpec['sources']): string {
  const [first, ...rest] = sources;
  return rest.length > 0 ? `${first.title} +${rest.length}` : first.title;
}

function BarsSources({
  sources,
  renderText,
}: {
  sources: BarsSpec['sources'];
  renderText: (text: string) => React.ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const buttonRef = useRef<HTMLButtonElement | null>(null);
  const listId = useId();

  return (
    <div
      className="markdown-bars-sources"
      // While the list is open it owns Escape: the app's own Escape shortcut (which would stop a
      // running reply) stands down for it, as for the other surfaces that mark themselves so.
      data-owns-escape={open ? '' : undefined}
      onKeyDown={(event) => {
        if (event.key !== 'Escape' || !open) return;
        // The chip's own list closes first; the key goes no further (search and dialogs listen for it too).
        event.stopPropagation();
        setOpen(false);
        buttonRef.current?.focus();
      }}
    >
      <button
        ref={buttonRef}
        type="button"
        className="markdown-bars-chip"
        aria-expanded={open}
        aria-controls={open ? listId : undefined}
        onClick={() => setOpen((value) => !value)}
      >
        <span className="markdown-bars-chip-text">{renderText(sourceChipLabel(sources))}</span>
        <ChevronDown size={12} strokeWidth={2} aria-hidden="true" className="markdown-bars-chip-icon" />
      </button>
      {open && (
        <ul id={listId} aria-label="Sources" className="markdown-bars-source-list">
          {sources.map((source) => (
            <li key={source.url}>
              <a href={source.url} target="_blank" rel="noopener noreferrer" className="markdown-bars-source-link">
                <span className="markdown-bars-source-title">{renderText(source.title)}</span>
                <span className="markdown-bars-source-host">{new URL(source.url).hostname}</span>
              </a>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/**
 * A ranked list of labelled bars: label left, value right, a track under them
 * filled to value/max. Plain DOM (no chart library), laid out by the stylesheet
 * (`.markdown-bars` in src/index.css) so it fits any width without scrolling.
 */
export function BarsBlock({ spec, renderText = (text) => text }: BarsBlockProps) {
  const captionId = useId();
  const highest = Math.max(...spec.items.map((item) => item.value));

  return (
    <figure
      className="markdown-bars"
      aria-labelledby={spec.title ? captionId : undefined}
      aria-label={spec.title ? undefined : 'Bar list'}
    >
      {spec.title && (
        <figcaption id={captionId} className="markdown-bars-title">
          {renderText(spec.title)}
        </figcaption>
      )}

      <ul className="markdown-bars-list">
        {spec.items.map((item, index) => {
          const fill = fillColor(item.color);
          return (
            <li key={`${index}-${item.label}`} className="markdown-bars-row" data-lit={item.value === highest || undefined}>
              <div className="markdown-bars-head">
                <span className="markdown-bars-label" title={item.label}>{renderText(item.label)}</span>
                <span className="markdown-bars-value">{formatBarsValue(item.value, spec)}</span>
              </div>
              <div className="markdown-bars-track" aria-hidden="true">
                <div
                  className="markdown-bars-fill"
                  style={{
                    width: `${barsFillPercent(item.value, spec.max)}%`,
                    ...(fill ? { backgroundColor: fill } : {}),
                  }}
                />
              </div>
            </li>
          );
        })}
      </ul>

      {(spec.note || spec.sources.length > 0) && (
        <div className="markdown-bars-foot">
          {spec.note && <div className="markdown-bars-note">{renderText(spec.note)}</div>}
          {spec.sources.length > 0 && <BarsSources sources={spec.sources} renderText={renderText} />}
        </div>
      )}
    </figure>
  );
}
