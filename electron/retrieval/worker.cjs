const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { Store } = require('./store.cjs');
const { fingerprint, pageText } = require('./text.cjs');
const { downloadFile, verifyModel } = require('./download.cjs');
const catalog = require('./models.json');
const { LocalOnnxEmbeddingProvider } = require('./provider.cjs');
let store, root, settings, provider, loaded, activeJob, activeDownload;
const cancellations = new Map();
const downloads = new Map();
const failures = new Map();
const queue = [];
let busy = false;
function exclusive(fn, priority = false) {
  return new Promise((resolve, reject) => {
    const task = { fn, resolve, reject };
    if (priority) queue.unshift(task); else queue.push(task);
    void drain();
  });
}
async function drain() {
  if (busy) return;
  busy = true;
  while (queue.length) {
    const task = queue.shift();
    try { task.resolve(await task.fn()); } catch (error) { task.reject(error); }
  }
  busy = false;
}
function modelById(id, enabled = true) {
  const model = catalog.find(model => model.id === id);
  if (!model || (enabled && !model.enabled)) throw new Error('This model is not validated for installation.');
  return model;
}
function modelRoot(model) { return path.join(root, 'models', model.id); }
function ready(model) {
  try {
    const marker = JSON.parse(fs.readFileSync(path.join(modelRoot(model), 'ready.json'), 'utf8'));
    return marker.key === model.key && model.files.every(file => fs.statSync(path.join(modelRoot(model), file.name)).size === file.bytes);
  } catch { return false; }
}
async function load(model) {
  if (!ready(model)) throw new Error('Install the selected embedding model in Settings → Semantic Search.');
  if (loaded === model.key) return provider;
  await verifyModel(model, modelRoot(model));
  provider ||= new LocalOnnxEmbeddingProvider();
  loaded = null;
  await provider.load(model, path.join(root, 'models'), settings.threads);
  loaded = model.key;
  return provider;
}
async function extract(job, request) {
  const bytes = request.data instanceof Uint8Array ? request.data : new Uint8Array(request.data);
  request.data = null;
  if (bytes.byteLength > 300 * 1024 * 1024 || fingerprint(bytes) !== request.documentId) throw new Error('Document identity does not match its contents.');
  // No PDF JavaScript or remote resources. Import only after an explicit indexing action.
  globalThis.pdfjsWorker ||= await import('pdfjs-dist/legacy/build/pdf.worker.mjs');
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const assetRoot = path.resolve(__dirname, '../..', 'dist/pdfjs');
  const task = pdfjs.getDocument({ data: bytes, enableXfa: false, isEvalSupported: false, useSystemFonts: false,
    cMapUrl: pathToFileURL(path.join(assetRoot, 'cmaps') + path.sep).href, cMapPacked: true,
    standardFontDataUrl: pathToFileURL(path.join(assetRoot, 'standard_fonts') + path.sep).href,
    useWorkerFetch: false,
    BinaryDataFactory: class {
      async fetch({ kind, filename }) {
        const directories = { cMapUrl: 'cmaps', standardFontDataUrl: 'standard_fonts', wasmUrl: 'wasm' };
        if (!directories[kind] || typeof filename !== 'string' || filename !== path.basename(filename)) throw new Error('Invalid PDF resource.');
        return new Uint8Array(await fs.promises.readFile(path.join(assetRoot, directories[kind], filename)));
      }
    } });
  const abort = () => { void task.destroy().catch(() => {}); };
  job.controller.signal.addEventListener('abort', abort, { once: true });
  try {
    const pdf = await task.promise;
    if (pdf.numPages > 10000) throw new Error('PDF exceeds 10,000 pages.');
    store.document(request.documentId, request.name, pdf.numPages);
    store.job(request.documentId, 'indexing');
    for (let pageNumber = 1; pageNumber <= pdf.numPages; pageNumber++) {
      job.controller.signal.throwIfAborted();
      if (store.db.prepare('SELECT 1 FROM pages WHERE document_id=? AND number=?').get(request.documentId, pageNumber)) continue;
      await exclusive(async () => {
        job.controller.signal.throwIfAborted();
        const page = await pdf.getPage(pageNumber);
        try {
          const content = await page.getTextContent({ disableNormalization: true });
          job.controller.signal.throwIfAborted();
          store.page(request.documentId, pageNumber, pageText(content.items));
        } finally { page.cleanup(); }
      });
      await new Promise(resolve => setImmediate(resolve));
    }
  } finally { job.controller.signal.removeEventListener('abort', abort); await task.destroy(); }
}
async function index(job, request) {
  try {
    const old = store.status(request.documentId);
    // Completed extraction is shared across every embedding model, including after restart.
    if (!old.total || old.pages !== old.total || !store.db.prepare('SELECT 1 FROM documents WHERE id=? AND extraction=? AND chunking=?').get(request.documentId, require('./text.cjs').EXTRACTION_VERSION, require('./text.cjs').CHUNK_VERSION)) await extract(job, request);
    else store.job(request.documentId, 'indexing');
    request.data = null;
    if (request.model) {
      const model = modelById(request.model);
      for (;;) {
        job.controller.signal.throwIfAborted();
        const count = await exclusive(async () => {
          job.controller.signal.throwIfAborted();
          const rows = store.missing(request.documentId, model, settings.batchSize);
          if (!rows.length) return 0;
          const runtime = await load(model);
          const vectors = await runtime.embedDocuments(rows.map(row => row.text), job.controller.signal);
          store.embeddings(request.documentId, model, rows, vectors);
          return rows.length;
        });
        if (!count) break;
        await new Promise(resolve => setImmediate(resolve));
      }
    }
    store.job(request.documentId, 'complete');
  } catch (error) {
    if (store.status(request.documentId).total) store.job(request.documentId, job.controller.signal.aborted ? (job.cancelled ? 'cancelled' : 'paused') : 'failed', job.controller.signal.aborted ? '' : String(error.message));
    else failures.set(request.documentId, { state: job.controller.signal.aborted ? (job.cancelled ? 'cancelled' : 'paused') : 'failed', error: job.controller.signal.aborted ? '' : String(error.message) });
  } finally { request.data = null; if (activeJob === job) activeJob = null; }
}
async function install(model) {
  const controller = new AbortController();
  activeDownload = { model: model.id, controller };
  const progress = { state: 'downloading', downloaded: 0, error: '' };
  downloads.set(model.id, progress);
  const staging = path.join(root, 'downloads', model.id, model.id);
  try {
    let finished = 0, persistedAt = 0;
    for (const file of model.files) {
      await downloadFile(model, file, path.join(staging, file.name), controller.signal, current => {
        progress.downloaded = finished + current;
        if (Date.now() - persistedAt > 250) {
          store.db.prepare('INSERT OR REPLACE INTO model_downloads VALUES(?,?,?)').run(model.id, 'downloading', progress.downloaded);
          persistedAt = Date.now();
        }
      });
      finished += file.bytes;
    }
    progress.state = 'verifying';
    await exclusive(async () => {
      controller.signal.throwIfAborted();
      await verifyModel(model, staging);
      const test = new LocalOnnxEmbeddingProvider();
      try {
        await test.load(model, path.dirname(staging), settings.threads);
        const docs = await test.embedDocuments(['The watchdog timeout resets the processor.', 'An Ethernet DMA timeout requires resetting the DMA controller.'], controller.signal);
        const query = await test.embedQuery('How do I recover an Ethernet DMA timeout?', controller.signal);
        const similarity = vector => vector.reduce((sum, value, i) => sum + value * query[i], 0);
        if (!(similarity(docs[1]) > similarity(docs[0]))) throw new Error('Model retrieval verification failed.');
      } finally { await test.dispose(); }
      controller.signal.throwIfAborted();
      const allowed = new Set(model.files.map(file => file.name));
      for (const file of await fs.promises.readdir(staging, { recursive: true, withFileTypes: true })) {
        if (!file.isFile()) continue;
        const filename = path.join(file.parentPath, file.name);
        if (!allowed.has(path.relative(staging, filename).split(path.sep).join('/'))) await fs.promises.rm(filename);
      }
      await fs.promises.writeFile(path.join(staging, 'ready.json'), JSON.stringify({ key: model.key }), { mode: 0o600 });
      await fs.promises.mkdir(path.dirname(modelRoot(model)), { recursive: true, mode: 0o700 });
      // Reinstalling invalidates the loaded session, never its persisted indexes.
      if (loaded === model.key) { await provider.dispose(); loaded = null; }
      await fs.promises.rm(modelRoot(model), { recursive: true, force: true });
      await fs.promises.rename(staging, modelRoot(model));
    });
    progress.state = 'ready';
    store.db.prepare('INSERT OR REPLACE INTO model_downloads VALUES(?,?,?)').run(model.id, 'ready', progress.downloaded);
  } catch (error) {
    progress.state = controller.signal.aborted ? 'paused' : 'failed';
    progress.error = controller.signal.aborted ? '' : String(error.message);
    store.db.prepare('INSERT OR REPLACE INTO model_downloads VALUES(?,?,?)').run(model.id, progress.state, progress.downloaded);
  } finally { activeDownload = null; }
}

async function dispatch(method, args) {
  if (method === 'init') {
    root = args.root;
    fs.mkdirSync(root, { recursive: true, mode: 0o700 });
    store = new Store(path.join(root, 'search.sqlite'));
    settings = store.setting('settings') || { activeModel: catalog[0].id, offline: false, threads: 2, batchSize: 4 };
    return true;
  }
  if (method === 'catalog') return { models: catalog.map(model => {
    const saved = store.db.prepare('SELECT * FROM model_downloads WHERE model=?').get(model.id);
    const state = downloads.get(model.id) || { state: saved?.state === 'downloading' ? 'paused' : saved?.state || 'not installed', downloaded: saved?.bytes || 0 };
    return { ...model, ...state, state: ready(model) ? 'ready' : state.state === 'ready' ? 'failed' : state.state };
  }), settings };
  if (method === 'configure') {
    modelById(args.activeModel);
    if (typeof args.offline !== 'boolean' || !Number.isInteger(args.threads) || args.threads < 1 || args.threads > 8 || !Number.isInteger(args.batchSize) || args.batchSize < 1 || args.batchSize > 16) throw new Error('Invalid search resource settings.');
    if (args.offline) activeDownload?.controller.abort();
    await exclusive(async () => { if (loaded && args.threads !== settings.threads) { await provider.dispose(); loaded = null; } settings = { activeModel: args.activeModel, offline: args.offline, threads: args.threads, batchSize: args.batchSize }; store.setting('settings', settings); });
    return;
  }
  if (method === 'install') {
    if (settings.offline) throw new Error('Turn off offline mode before downloading a model.');
    if (activeDownload) throw new Error('Another model download is in progress.');
    if (activeJob) throw new Error('Pause indexing before installing another model.');
    const model = modelById(args.model);
    if (model.requiresLicenseAcceptance && args.acceptLicense !== true) throw new Error('Review and accept this model’s license terms before installing it.');
    if (model.requiresLicenseAcceptance) store.setting('license:' + model.key, { accepted: Date.now(), url: model.licenseUrl });
    void install(model);
    return;
  }
  if (method === 'cancelDownload') { if (activeDownload?.model === args.model) activeDownload.controller.abort(); return; }
  if (method === 'uninstall') {
    const model = modelById(args.model);
    if (activeDownload || activeJob) throw new Error('Pause indexing and model downloads first.');
    return exclusive(async () => {
      if (loaded === model.key) { await provider.dispose(); loaded = null; }
      await fs.promises.rm(modelRoot(model), { recursive: true, force: true });
      downloads.delete(model.id);
      store.db.prepare('DELETE FROM model_downloads WHERE model=?').run(model.id);
    });
  }
  if (method === 'status') {
    const result = store.status(args.documentId, args.model ? modelById(args.model) : null);
    if (failures.has(args.documentId)) return { ...result, ...failures.get(args.documentId) };
    if (activeJob?.id === args.documentId && !result.total) return { ...result, state: 'indexing' };
    return result;
  }
  if (method === 'index') {
    if (activeJob) throw new Error('Another document is being indexed. Pause it first.');
    if (args.model && !ready(modelById(args.model))) throw new Error('Install the selected embedding model first.');
    failures.delete(args.documentId);
    const job = { id: args.documentId, controller: new AbortController() };
    activeJob = job;
    void index(job, args);
    return;
  }
  if (method === 'pause') { if (activeJob?.id === args.documentId) activeJob.controller.abort(); return; }
  if (method === 'cancelIndex') { if (activeJob?.id === args.documentId) { activeJob.cancelled = true; activeJob.controller.abort(); } return; }
  if (method === 'cancel') { cancellations.get(args.id)?.abort(); return; }
  if (method === 'search') {
    const controller = new AbortController();
    cancellations.set(args.id, controller);
    try {
      return await exclusive(async () => {
        controller.signal.throwIfAborted();
        const model = args.mode === 'exact' ? null : modelById(args.model || settings.activeModel);
        const vector = model ? await (await load(model)).embedQuery(args.query, controller.signal) : null;
        const results = store.search(args, model, vector);
        controller.signal.throwIfAborted();
        return results;
      }, true);
    } finally { cancellations.delete(args.id); }
  }
  throw new Error('Unknown retrieval method.');
}
process.parentPort.on('message', async ({ data: { id, method, args } }) => {
  try { process.parentPort.postMessage({ id, result: await dispatch(method, args) }); }
  catch (error) { process.parentPort.postMessage({ id, error: String(error.message || error).slice(0, 2048) }); }
});
