# Local retrieval architecture

Audit baseline: `0590fac`, Folio 1.16.1.

The React reader in `src/App.tsx` owns a pdf.js `PDFDocumentProxy`. `SearchBar`
and `SearchResults` use `PDFFindController` and its event bus. Preserve this path,
including Ctrl+F and match highlighting. `src/pdf.ts` configures pdf.js assets and
disables XFA. `recent.contentKey` hashes every byte with SHA-256; IndexedDB owns
annotations, bookmarks, reading position and recent PDFs. Retrieval uses a separate
database and never writes these stores. Password-protected PDFs must not leave
plaintext search indexes on disk.

`electron/main.cjs` authenticates IPC senders, `preload.cjs` exposes explicit
capabilities to the sandboxed renderer. Follow that boundary. Existing AI in
`electron/ai.cjs` handles remote generation/authentication; local retrieval neither
imports it nor requires its configuration. `convert.cjs` already demonstrates
Electron utility-process isolation. CI builds and runs hidden Electron smoke tests
on Linux, macOS and Windows. Electron Builder packages `dist` and `electron`;
backend PDF assets and native inference/vector libraries need explicit packaging.

## Implementation sequence

1. Persistent shared extraction, page-local chunks and FTS5; transactional page
   checkpoints, content identity verification, exact retrieval tests.
2. Lazy utility-process ONNX provider, model-specific formatting, separate vector
   indexes, RRF hybrid retrieval and cancellation.
3. Explicit verified model installation and settings; extend the existing search
   panel with advanced results and page navigation.
4. Resume/partial coverage/resource limits, hidden integration tests and benchmark
   tooling. Record measurements and platform validation separately from targets.

## Invariants

Opening PDFs, navigation, annotations, bookmarks and existing find require no
retrieval process, embedding runtime, installed model or network. Only an explicit
index/search/settings action starts retrieval; ONNX is dynamically imported only
when an installed model is explicitly used. Downloads require Install.

Extraction and chunking belong to the document content hash plus extraction and
chunking configuration version. They are independent of embedding models. Every
model/revision/configuration owns its own vector table and completion checkpoints.
Switching a model reuses extracted pages and shared chunks; it never deletes other
indexes. Changed bytes produce a different document identity, even under the same
filename; moved identical bytes reuse the index. No local query or document text
is transmitted to a provider.

## Using the feature

Open **Semantic search** from its toolbar icon or Ctrl+Shift+F (⌘⇧F on macOS).
It uses a dedicated sidebar beside the PDF. Ctrl+F opens basic find in the same
sidebar space, with a fixed query field and scrollable matching pages. Basic find,
semantic search, Ask AI and version history share one right-hand panel.
Both shortcuts use selected PDF text as the query, including when a search panel
is already open.
Exact uses the local persistent FTS5 index; Semantic and Hybrid use the selected
installed model. **Manage embedding models** opens Settings → Semantic Search.
Choose Install explicitly, accept Gemma's terms if applicable, and build the index.
Typing hides the initial configuration and searches after a short debounce. The
query field stays anchored at the bottom while results scroll above it. Search
options restores the configuration without clearing the query; clearing the query
also restores it.
Models remain optional. The normal find bar continues working while indexing.

Shared extraction is keyed by the full PDF content identity and extraction/chunking
versions. Starting another model's index sends no PDF bytes when shared extraction
is complete. Pages and chunks are never reconstructed for a model switch.
Token estimates define shared chunks; the actual model tokenizer checks inference
limits and splits overlong inputs without truncating the original passage. Split
embeddings are normalized and averaged. Vectors are never mixed across revisions,
quantization variants or embedding configurations. Per-model chunk checkpoints
avoid repeatedly scanning the completed prefix of a large embedding index.

The utility process serializes inference/storage batches, prioritizes foreground
search requests, bounds the RPC queue, and supports query cancellation and
pause/cancel/resume of indexing. A cancelled index retains committed pages and
vectors. A restart changes interrupted jobs to paused. A page is committed only
after extraction completes and cancellation is checked. Downloads retain partial
files, validate resumed ranges and every SHA-256, and rename the verified model
directory only after a local embedding/retrieval smoke test. Runtime model loading
uses local files only regardless of the download offline setting.

The backend lives in `electron/retrieval/`; `electron/retrieval.cjs` is its authenticated
IPC entry point. `src/retrieval.ts` defines provenance, embedding, retrieval and
future generation contracts. `AdvancedSearch` and `EmbeddingModels` supply the UI.
The database is `retrieval/search.sqlite` under Electron's per-user data directory;
models and resumable downloads live beside it. This is separate from IndexedDB
annotations/bookmarks and from the installed application directory.

## Validated scope and remaining work

- BGE Small EN v1.5 (`q8`), MiniLM (`q8`), EmbeddingGemma (`q4`) and Qwen3 (`q8`)
  passed real loading, dimensionality, basic retrieval and offline checks in the
  Linux Electron app and its built ASAR. Italian queries against English passages
  are checked for Gemma and Qwen. Gemma `q8` terminated the utility process (exit
  133) locally; it is not offered. The exact cause is not established.
- Normal startup/open/find never launch retrieval. ONNX is dynamically imported
  only for an explicit semantic operation or installation verification.
- The default hidden smoke requires no downloads. Opt-in model tests exercise
  installation, offline retrieval, switching without resending PDF bytes, result
  highlighting/navigation, partial indexes, cancel/pause/resume and restart.
- Search currently covers the open document. Other PDFs' indexes remain stored,
  but a cross-document library search/open workflow is not implemented.
- Inference uses CPU only. Threads and indexing batch size are configurable;
  GPU acceleration and a hard per-process memory budget are not implemented.
- Extraction reads PDF text only. Image-only scans require a searchable text layer;
  the reader's transient OCR output is not indexed by this backend. Password-protected
  documents are excluded to preserve Folio's existing no-plaintext-persistence rule.
- Source provenance includes content hash, page and original extracted-text offsets.
  Coordinates and automatic section-heading detection are not provided. Clicking a
  passage navigates and uses the existing find controller to highlight its opening.
- No chat or generation provider is added. Generation interfaces are future contracts.
- Real complex manuals and Windows/macOS execution remain outstanding. See
  [retrieval-benchmarks.md](retrieval-benchmarks.md) for measured synthetic results.

After rebasing onto `16f8da3`, the full `npm run smoke` passes on Linux,
including OCR, printing and retrieval. The smoke uses an explicit desktop viewport
and selects page 1 before checking that bookmarking another page does not navigate.
The earlier OCR fixture failures describe the original `0590fac` baseline, not
this validation. Windows/macOS execution remains outstanding.
