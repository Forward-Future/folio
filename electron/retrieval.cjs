const path = require('node:path');
const { app, utilityProcess } = require('electron');
let worker, starting, serial = 0;
const pending = new Map();
function call(method, args) {
  if (pending.size >= 32) return Promise.reject(new Error('Search queue is full. Try again shortly.'));
  const id = ++serial;
  return new Promise((resolve, reject) => { pending.set(id, { resolve, reject }); worker.postMessage({ id, method, args }); });
}
function start() {
  if (starting) return starting;
  worker = utilityProcess.fork(path.join(__dirname, 'retrieval/worker.cjs'), [], { serviceName: 'Folio local search', stdio: 'pipe' });
  worker.stderr?.on('data', chunk => console.error('[local search]', String(chunk).trim()));
  worker.on('message', message => {
    const entry = pending.get(message.id);
    if (!entry) return;
    pending.delete(message.id);
    if (message.error) entry.reject(new Error(message.error)); else entry.resolve(message.result);
  });
  worker.on('exit', code => {
    for (const entry of pending.values()) entry.reject(new Error(`Local search stopped (exit ${code}). Retry to resume.`));
    pending.clear(); worker = null; starting = null;
  });
  starting = call('init', { root: path.join(app.getPath('userData'), 'retrieval') });
  return starting;
}
function validate(method, args) {
  if (!args || typeof args !== 'object') throw new Error('Invalid search request.');
  const documentMethods = ['status', 'index', 'pause', 'cancelIndex', 'search'];
  if (documentMethods.includes(method) && (typeof args.documentId !== 'string' || !/^sha256(?:-full)?:[a-f0-9]{64}:\d{1,10}$/.test(args.documentId))) throw new Error('Invalid document identity.');
  if (args.model !== undefined && (typeof args.model !== 'string' || args.model.length > 100)) throw new Error('Invalid model.');
  if (method === 'index' && ((args.data !== undefined && (!(args.data instanceof Uint8Array) || args.data.length > 300 * 1024 * 1024)) || typeof args.name !== 'string' || args.name.length > 1024)) throw new Error('Invalid document.');
  if (method === 'search' && (!['exact', 'semantic', 'hybrid'].includes(args.mode) || typeof args.query !== 'string' || args.query.length > 4096 || !Number.isInteger(args.limit) || args.limit < 1 || args.limit > 100 || args.scope !== 'document' || (args.phrase !== undefined && typeof args.phrase !== 'boolean'))) throw new Error('Invalid query.');
  if (['search', 'cancel'].includes(method) && (typeof args.id !== 'string' || args.id.length > 100)) throw new Error('Invalid search identifier.');
}
function register(handle) {
  // Keep capabilities explicit; never expose arbitrary worker commands or filesystem paths.
  for (const method of ['catalog', 'configure', 'install', 'cancelDownload', 'uninstall', 'status', 'index', 'pause', 'cancelIndex', 'search', 'cancel']) {
    handle('folio:retrieval-' + method, async (_event, args = {}) => {
      validate(method, args);
      await start();
      return call(method, args);
    });
  }
  app.on('before-quit', () => worker?.kill());
}
module.exports = { register };
