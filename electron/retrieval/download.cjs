const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { Readable } = require('node:stream');
const { pipeline } = require('node:stream/promises');

async function digest(file) {
  const hash = crypto.createHash('sha256');
  for await (const block of fs.createReadStream(file)) hash.update(block);
  return hash.digest('hex');
}
async function valid(file, spec) {
  try { return (await fs.promises.stat(file)).size === spec.bytes && await digest(file) === spec.sha256; }
  catch { return false; }
}
async function fetchPinned(url, options, fetchFile = fetch) {
  for (let i = 0; i < 8; i++) {
    const target = new URL(url);
    if (target.protocol !== 'https:' || !['huggingface.co', 'hf.co', 'xethub.hf.co'].some(host => target.hostname === host || target.hostname.endsWith('.' + host))) throw new Error('Untrusted model download location.');
    const response = await fetchFile(target, { ...options, redirect: 'manual' });
    if (![301, 302, 303, 307, 308].includes(response.status)) return response;
    await response.body?.cancel();
    url = new URL(response.headers.get('location'), target).href;
  }
  throw new Error('Too many model download redirects.');
}
async function downloadFile(model, spec, target, signal, progress, fetchFile) {
  await fs.promises.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
  if (await valid(target, spec)) { progress(spec.bytes); return; }
  const partial = target + '.part';
  let offset = (await fs.promises.stat(partial).catch(() => ({ size: 0 }))).size;
  if (offset > spec.bytes) { await fs.promises.rm(partial, { force: true }); offset = 0; }
  if (offset < spec.bytes) {
    const response = await fetchPinned(`https://huggingface.co/${model.repo}/resolve/${model.revision}/${spec.name}`, {
      headers: offset ? { Range: `bytes=${offset}-` } : {}, signal: AbortSignal.any([signal, AbortSignal.timeout(30 * 60_000)]),
      credentials: 'omit', referrerPolicy: 'no-referrer',
    }, fetchFile);
    if (![200, 206].includes(response.status) || !response.body) throw new Error(`Download failed (${response.status}).`);
    if (response.status === 206) {
      if (response.headers.get('content-range') !== `bytes ${offset}-${spec.bytes - 1}/${spec.bytes}`) { await response.body.cancel(); throw new Error('Invalid resumed download range.'); }
    } else offset = 0;
    let received = offset;
    const source = Readable.fromWeb(response.body);
    source.on('data', chunk => { received += chunk.length; if (received > spec.bytes) source.destroy(new Error('Unexpected model file size.')); else progress(received); });
    await pipeline(source, fs.createWriteStream(partial, { flags: offset ? 'a' : 'w', mode: 0o600 }), { signal });
  }
  if (!await valid(partial, spec)) {
    await fs.promises.rm(partial, { force: true });
    throw new Error('Model checksum verification failed. Retry the download.');
  }
  await fs.promises.rename(partial, target);
}
async function verifyModel(model, directory) {
  for (const spec of model.files) if (!await valid(path.join(directory, spec.name), spec)) throw new Error('Model files are missing or changed. Reinstall this model.');
}
module.exports = { digest, valid, downloadFile, verifyModel };
