import { memo, useState, type ReactNode } from "react";
import { Highlight, themes } from "prism-react-renderer";

/**
 * One "code sample" inside a tab. A tab can contain multiple samples —
 * e.g. the GraphQL query and a JSON variables payload — which render as
 * stacked code blocks with small labels.
 */
interface CodeSample {
  /** Label above the block, e.g. "Query" or "Variables". */
  label?: string;
  /** Prism language: "graphql" | "json" | "bash" | "javascript" (default "graphql"). */
  language?: string;
  /** Optional inline caption above the block. */
  caption?: ReactNode;
  /** Raw text. Leading indent is normalized; trailing whitespace trimmed. */
  code: string;
}

interface QueryPreviewProps {
  /** Heading above the tab strip. */
  heading?: string;
  /** Tabs. First is shown by default. */
  blocks: Array<{
    label: string;
    /** Caption shown right under the tab strip for the currently-active tab. */
    caption?: ReactNode;
    tone?: "info" | "success";
    /** One or more code samples in the tab. For back-compat, `code` alone is accepted. */
    samples?: CodeSample[];
    /** Shortcut: pass a single code string when you don't need a label/stack. */
    code?: string;
    language?: string;
  }>;
}

/**
 * Strip a leading `#graphql` pragma and the common leading indent so the
 * rendered block isn't offset by how the string was written in source.
 *
 * Results are memoized by source string. The code samples we render are
 * module-scoped constants (PRODUCTS_BULK_QUERY, PRODUCT_CREATE, etc.), so
 * we only ever do this work once per string even if the component re-
 * renders a dozen times (tab switches, Suspense resolution, etc.).
 */
const normalizeStrCache = new Map<string, string>();
function normalizeCode(raw: string): string {
  // Bounded by the number of unique source strings (a few dozen at most
  // in this app).
  const cached = normalizeStrCache.get(raw);
  if (cached !== undefined) return cached;

  let code = raw.replace(/^\s*#graphql\s*\n/, "");
  code = code.replace(/^\n+/, "").replace(/\s+$/, "");

  const lines = code.split("\n");
  let minIndent = Infinity;
  for (const line of lines) {
    if (line.trim().length === 0) continue;
    const match = line.match(/^(\s*)/);
    if (match) minIndent = Math.min(minIndent, match[1]!.length);
  }
  if (Number.isFinite(minIndent) && minIndent > 0) {
    code = lines
      .map((l) => (l.length >= minIndent ? l.slice(minIndent) : l))
      .join("\n");
  }
  normalizeStrCache.set(raw, code);
  return code;
}

/**
 * One syntax-highlighted code block. Uses the GitHub light theme which
 * reads well on the subdued-surface background we use elsewhere.
 *
 * Memoized — re-tokenizing the long bulk-query strings on every parent
 * render (tab switch, Suspense resolution, etc.) is the slow path.
 */
const CodeBlock = memo(function CodeBlock({
  code,
  language,
}: {
  code: string;
  language: string;
}) {
  const normalized = normalizeCode(code);
  return (
    <Highlight theme={themes.github} code={normalized} language={language}>
      {({ className, style, tokens, getLineProps, getTokenProps }) => (
        <pre
          className={`qp-block ${className}`}
          style={{
            ...style,
            margin: 0,
            padding: "12px 14px",
            borderRadius: 6,
            border: "1px solid rgba(0, 0, 0, 0.08)",
            overflowX: "auto",
            fontSize: 12,
            lineHeight: 1.5,
            fontFamily:
              "ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace",
          }}
        >
          {tokens.map((line, i) => {
            const { key: lineKey, ...lineProps } = getLineProps({ line, key: i });
            return (
              <div key={i} {...lineProps}>
                {line.map((token, idx) => {
                  const { key: tokenKey, ...tokenProps } = getTokenProps({
                    token,
                    key: idx,
                  });
                  return <span key={idx} {...tokenProps} />;
                })}
              </div>
            );
          })}
        </pre>
      )}
    </Highlight>
  );
});

/**
 * Tabbed code preview used by the benchmark form. Shows the GraphQL and any
 * accompanying JSON variables side-by-side so users can see exactly what
 * we'll send. Syntax-highlighted via prism-react-renderer.
 */
export function QueryPreview({ heading, blocks }: QueryPreviewProps) {
  const [activeIdx, setActiveIdx] = useState(0);
  const active = blocks[activeIdx]!;

  // Accept the legacy single-block shape (top-level `code`/`language`).
  const samples: CodeSample[] =
    active.samples && active.samples.length > 0
      ? active.samples
      : [{ code: active.code ?? "", language: active.language ?? "graphql" }];

  return (
    <>
      <style>{`
        .qp-wrap { display: block; }
        .qp-heading { margin-bottom: 8px; }
        .qp-tabs {
          display: flex;
          gap: 4px;
          margin-bottom: 10px;
          border-bottom: 1px solid rgba(0, 0, 0, 0.08);
        }
        .qp-tab {
          appearance: none;
          border: 0;
          background: transparent;
          padding: 8px 12px;
          font: inherit;
          font-size: 13px;
          font-weight: 500;
          cursor: pointer;
          color: rgba(0, 0, 0, 0.7);
          border-bottom: 2px solid transparent;
          margin-bottom: -1px;
        }
        .qp-tab:hover { color: rgba(0, 0, 0, 0.95); }
        .qp-tab[data-active="true"] {
          color: rgb(46, 46, 46);
          border-bottom-color: rgb(46, 46, 46);
        }
        .qp-tab[data-tone="info"][data-active="true"] {
          color: rgb(39, 79, 168);
          border-bottom-color: rgb(39, 79, 168);
        }
        .qp-tab[data-tone="success"][data-active="true"] {
          color: rgb(46, 101, 66);
          border-bottom-color: rgb(46, 101, 66);
        }
        .qp-caption {
          margin-bottom: 10px;
          font-size: 12px;
          color: rgba(0, 0, 0, 0.65);
        }
        .qp-caption code {
          background: rgba(0, 0, 0, 0.06);
          padding: 1px 4px;
          border-radius: 3px;
          font-size: 12px;
          font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
        }
        .qp-sample-label {
          font-size: 11px;
          font-weight: 600;
          letter-spacing: 0.02em;
          text-transform: uppercase;
          color: rgba(0, 0, 0, 0.55);
          margin: 14px 0 6px;
        }
        .qp-sample-label:first-child { margin-top: 0; }
        .qp-sample-caption {
          font-size: 12px;
          color: rgba(0, 0, 0, 0.65);
          margin-bottom: 6px;
        }
        .qp-sample-caption code {
          background: rgba(0, 0, 0, 0.06);
          padding: 1px 4px;
          border-radius: 3px;
          font-size: 12px;
          font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
        }
      `}</style>
      <div className="qp-wrap">
        {heading && (
          <div className="qp-heading">
            <s-text type="strong">{heading}</s-text>
          </div>
        )}
        <div className="qp-tabs" role="tablist">
          {blocks.map((b, i) => (
            <button
              key={b.label}
              type="button"
              role="tab"
              className="qp-tab"
              data-active={i === activeIdx}
              data-tone={b.tone ?? ""}
              aria-selected={i === activeIdx}
              onClick={() => setActiveIdx(i)}
            >
              {b.label}
            </button>
          ))}
        </div>
        {active.caption && <div className="qp-caption">{active.caption}</div>}
        {samples.map((s, i) => (
          <div key={i}>
            {s.label && <div className="qp-sample-label">{s.label}</div>}
            {s.caption && <div className="qp-sample-caption">{s.caption}</div>}
            <CodeBlock code={s.code} language={s.language ?? "graphql"} />
          </div>
        ))}
      </div>
    </>
  );
}
