import { useEffect, useRef, useState } from "react";
import { Icon } from "./icons";
import type { PDFDocumentProxy } from "./pdf";
import type { EmbeddingModelConfig, IndexStatus, SearchMode, SearchResult } from "./retrieval";

function Excerpt({ text, query }: { text: string; query: string }) {
  const terms = query.match(/[\p{L}\p{N}_]+/gu) || [];
  const pattern = terms.map(term => term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|");
  if (!pattern) return <>{text}</>;
  const regex = new RegExp(`(${pattern})`, "giu");
  return <>{text.split(regex).map((part, i) => i % 2 ? <mark key={i}>{part}</mark> : part)}</>;
}

export function AdvancedSearch({ documentId, name, pdf, protectedDocument, onSelect, onClose, onSettings, queryRequest }: {
  queryRequest?: { text: string } | null;
  documentId: string;
  name: string;
  pdf: PDFDocumentProxy;
  protectedDocument: boolean;
  onSelect: (result: SearchResult) => void;
  onClose: () => void;
  onSettings: () => void;
}) {
  const api = window.folioDesktop!.retrieval;
  const [mode, setMode] = useState<SearchMode>("semantic");
  const [models, setModels] = useState<EmbeddingModelConfig[]>([]);
  const [model, setModel] = useState("");
  const [query, setQuery] = useState(queryRequest?.text ?? "");
  const [limit, setLimit] = useState(20);
  const [phrase, setPhrase] = useState(false);
  const [optionsOpen, setOptionsOpen] = useState(false);
  const [searched, setSearched] = useState(false);
  const [status, setStatus] = useState<IndexStatus>();
  const [results, setResults] = useState<SearchResult[]>([]);
  const [busy, setBusy] = useState(false);
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState("");
  const request = useRef("");
  const queryInput = useRef<HTMLInputElement>(null);
  const debounce = useRef(0);
  useEffect(() => {
    let active = true;
    void api.catalog().then(value => { if (active) { setModels(value.models); setModel(value.settings.activeModel); } }).catch(e => { if (active) setError(String(e)); });
    return () => { active = false; window.clearTimeout(debounce.current); if (request.current) void api.cancel(request.current).catch(() => {}); request.current = ""; };
  }, [api]);
  useEffect(() => {
    let active = true, pending = false;
    const refresh = async () => {
      if (pending) return;
      pending = true;
      try {
        const [value, catalog] = await Promise.all([api.status(documentId, mode === "exact" ? undefined : model || undefined), api.catalog()]);
        if (active) { setStatus(value); setModels(catalog.models); }
      }
      catch (e) { if (active) setError(String(e)); }
      finally { pending = false; }
    };
    void refresh();
    const timer = window.setInterval(() => void refresh(), 1000);
    return () => { active = false; window.clearInterval(timer); };
  }, [api, documentId, model, mode]);
  const cancel = () => {
    window.clearTimeout(debounce.current);
    if (request.current) void api.cancel(request.current).catch(() => {});
    request.current = ""; setBusy(false);
  };
  const invalidate = () => { cancel(); setResults([]); setError(""); setSearched(false); };
  useEffect(() => {
    if (!queryRequest) return;
    invalidate();
    setOptionsOpen(false);
    setQuery(queryRequest.text);
    queryInput.current?.focus();
  }, [queryRequest]);
  const search = async () => {
    cancel();
    const id = crypto.randomUUID(); request.current = id;
    setBusy(true); setResults([]); setError(""); setSearched(false);
    try {
      const found = await api.search({ id, documentId, query, mode, model, limit, scope: "document", phrase });
      // Render in small groups so long result lists don't delay reader input.
      for (let i = 0; i < Math.max(1, found.length); i += 10) {
        if (request.current !== id) return;
        setResults(found.slice(0, i + 10));
        await new Promise(resolve => window.setTimeout(resolve, 0));
      }
      if (request.current === id) setSearched(true);
    } catch (e) { if (request.current === id) setError(String(e)); }
    finally { if (request.current === id) { setBusy(false); request.current = ""; } }
  };
  const index = async () => {
    setStarting(true); setError("");
    try { await api.index({ documentId, name, data: status?.needsExtraction === false ? undefined : await pdf.getData(), model: mode === "exact" ? undefined : model }); }
    catch (e) { setError(String(e)); }
    finally { setStarting(false); }
  };
  const selected = models.find(entry => entry.id === model);
  const needsModel = mode !== "exact" && selected?.state !== "ready";
  const hasQuery = !!query.trim();
  const configuring = !hasQuery || optionsOpen;
  const canSearch = !protectedDocument && !needsModel && !!status?.pages && (mode === "exact" || !!status.embedded);
  useEffect(() => {
    if (!hasQuery || !canSearch) return;
    debounce.current = window.setTimeout(() => void search(), 350);
    return () => window.clearTimeout(debounce.current);
    // Search captures the current query/options; status polling must not repeat inference.
  }, [query, mode, model, limit, phrase, canSearch]);

  return <aside className="ai-panel semantic-panel" aria-label="Semantic search">
    <header className="ai-head">
      <div className="ai-title"><Icon name="semanticSearch" size={16} /> Semantic search</div>
      <div className="ai-head-actions">
        <button className="pill-btn" aria-label="Search options" title="Search options" aria-expanded={configuring}
          disabled={!hasQuery} onClick={() => setOptionsOpen(!optionsOpen)}><Icon name="settings" size={16} /></button>
        <button className="pill-btn" aria-label="Close semantic search" title="Close" onClick={onClose}><Icon name="close" size={16} /></button>
      </div>
    </header>
    <div className="semantic-body">
      {configuring ? <div className="semantic-options" aria-label="Search configuration">
        <p className="search-hint">Search passages in this document. Everything stays on this device.</p>
        <label>Search mode <select aria-label="Search mode" value={mode} onChange={e => { invalidate(); setMode(e.target.value as SearchMode); }}>
          <option value="exact">Exact</option><option value="semantic">Semantic</option><option value="hybrid">Hybrid</option>
        </select></label>
        {mode !== "exact" && <label>Embedding model <select aria-label="Embedding model" value={model} onChange={e => { invalidate(); setModel(e.target.value); }}>
          {models.filter(entry => entry.enabled).map(entry => <option value={entry.id} key={entry.id}>{entry.name} ({entry.state})</option>)}
        </select></label>}
        <label>Results <select aria-label="Result count" value={limit} onChange={e => { invalidate(); setLimit(Number(e.target.value)); }}>
          {[10, 20, 50, 100].map(n => <option key={n}>{n}</option>)}
        </select></label>
        {mode !== "semantic" && <label><input type="checkbox" checked={phrase} onChange={e => { invalidate(); setPhrase(e.target.checked); }} /> Match phrase</label>}
        <button className="btn ghost" onClick={onSettings}>Manage embedding models</button>
        {!protectedDocument && <>
          <p role="status" className="search-hint">{status ? `${status.pages} / ${status.total || pdf.numPages} pages extracted · ${status.chunks} passages${mode === "exact" ? "" : ` · ${status.embedded} embedded`} · ${status.state}` : "Checking index…"}</p>
          {status?.state === "indexing" ? <div className="semantic-index-actions">
            <button className="btn ghost" onClick={() => void api.pause(documentId).catch(e => setError(String(e)))}>Pause indexing</button>
            <button className="btn ghost" onClick={() => void api.cancelIndex(documentId).catch(e => setError(String(e)))}>Cancel indexing</button>
          </div> : <button className="btn ghost" disabled={starting || needsModel} onClick={() => void index()}>
            {starting ? "Starting…" : status?.pages ? "Resume / complete index" : "Index document"}
          </button>}
        </>}
      </div> : <div className="search-result-list semantic-results" aria-label="Matching passages" aria-busy={busy}>
        {results.map(result => <button key={result.id} onClick={() => onSelect(result)} aria-label={`Locate passage on page ${result.page}`}>
          <strong>Page {result.page}</strong>
          <span><Excerpt text={result.text} query={query} /></span>
        </button>)}
        {busy && <p className="search-hint" role="status">Searching…</p>}
        {searched && !results.length && !busy && <p className="search-hint">No matching passages in the indexed pages.</p>}
      </div>}
      {protectedDocument ? <p className="search-hint">Password-protected documents are not saved to search indexes. Use Find in document.</p> : <>
        {needsModel && <p className="search-hint">Install the selected model in Settings. Exact search remains available in Search options.</p>}
        {!needsModel && !canSearch && status && <p className="search-hint">Build the document index from Search options to search its passages.</p>}
        {status && (status.pages < (status.total || pdf.numPages) || (mode !== "exact" && status.embedded < status.chunks)) && <p className="search-hint">Index incomplete. Results cover only indexed passages.</p>}
      </>}
      {status?.error && <p className="form-error" role="alert">{status.error}</p>}
      {error && <p className="form-error" role="alert">{error}</p>}
    </div>
    <footer className="ai-foot semantic-foot">
      <form className="composer" onSubmit={e => { e.preventDefault(); if (canSearch && hasQuery) void search(); }}>
        <input ref={queryInput} id="folio-semantic-search" autoFocus type="search" aria-label="Search passages" placeholder="Search this document…"
          disabled={protectedDocument} value={query} maxLength={4096} onChange={e => { invalidate(); setOptionsOpen(false); setQuery(e.target.value); }}
          onKeyDown={e => { if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); onClose(); } }} />
        {busy ? <button className="send-btn" type="button" aria-label="Cancel search" title="Cancel search" onClick={cancel}><Icon name="stop" size={16} /></button> :
          <button className="send-btn" type="submit" aria-label="Search" title="Search (Enter)" disabled={!canSearch || !hasQuery}><Icon name="search" size={16} /></button>}
      </form>
      <div className="semantic-meta">{mode === "exact" ? "Exact" : `${mode === "hybrid" ? "Hybrid" : "Semantic"} · ${selected?.name || "Choose a model"}`}</div>
    </footer>
  </aside>;
}
