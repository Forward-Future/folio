import { useEffect, useRef, useState, type ReactNode } from "react";
import { Icon } from "./icons";
import { keys } from "./platform";

/** pdf.js FindState: FOUND 0, NOT_FOUND 1, WRAPPED 2, PENDING 3 */
export interface FindResult {
  current: number;
  total: number;
  state: number | null;
}

type FindOpts = { again?: boolean; previous?: boolean; caseSensitive?: boolean; entireWord?: boolean };

export function SearchBar({
  result,
  recognizing,
  queryRequest,
  onFind,
  onClose,
  children,
}: {
  children: ReactNode;
  result: FindResult;
  recognizing: boolean;
  queryRequest?: { text: string } | null;
  onFind: (q: string, o: FindOpts) => void;
  onClose: () => void;
}) {
  const [query, setQuery] = useState(queryRequest?.text ?? "");
  const input = useRef<HTMLInputElement>(null);
  const [caseSensitive, setCase] = useState(false);
  const [entireWord, setWord] = useState(false);

  useEffect(() => {
    if (!queryRequest) return;
    setQuery(queryRequest.text);
    input.current?.focus();
    input.current?.select();
  }, [queryRequest]);

  // Search as you type, debounced so large documents stay responsive.
  useEffect(() => {
    const t = window.setTimeout(() => onFind(query, { caseSensitive, entireWord }), 160);
    return () => window.clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [query, caseSensitive, entireWord]);

  const step = (previous: boolean) => query && onFind(query, { again: true, previous, caseSensitive, entireWord });
  const status = !query ? "" : result.state === 3 ? "Searching…" : result.total === 0 ? "No results" : `${result.current} of ${result.total}`;

  return (
    <aside className="ai-panel find-panel" aria-label="Find in document">
      <header className="ai-head">
        <div className="ai-title"><Icon name="search" size={16} /> Find in document</div>
        <div className="ai-head-actions">
          <button className="pill-btn" onClick={onClose} aria-label="Close find" title="Close (Esc)"><Icon name="close" size={16} /></button>
        </div>
      </header>
      {children}
      <footer className="ai-foot find-foot">
        <div className="composer searchbar" role="search">
          <input ref={input} id="folio-search" aria-label="Find in document" autoFocus placeholder="Find in document"
            value={query} onChange={e => setQuery(e.target.value)} spellCheck={false}
            onKeyDown={e => {
              if (e.key === "Enter") { e.preventDefault(); step(e.shiftKey); }
              else if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); onClose(); }
            }} />
        </div>
        <div className="find-controls">
          <span role="status" className={`search-status ${query && result.total === 0 && result.state !== 3 && !recognizing ? "miss" : ""}`}>{status}</span>
          <button className={`chip ${caseSensitive ? "on" : ""}`} onClick={() => setCase(!caseSensitive)} title="Match case" aria-pressed={caseSensitive}>Aa</button>
          <button className={`chip ${entireWord ? "on" : ""}`} onClick={() => setWord(!entireWord)} title="Whole words" aria-pressed={entireWord}><u>ab</u></button>
          <button className="pill-btn" onClick={() => step(true)} disabled={!result.total} title={keys("Previous (Shift+Enter)")}><Icon name="chevronUp" size={16} /></button>
          <button className="pill-btn" onClick={() => step(false)} disabled={!result.total} title="Next (Enter)"><Icon name="chevronDown" size={16} /></button>
        </div>
        {query && recognizing && <span className="search-progress" role="status">Results may be incomplete while text is being recognized</span>}
      </footer>
    </aside>
  );
}
