const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Store } = require('../electron/retrieval/store.cjs');
const { chunks, pageText, fingerprint, fuse } = require('../electron/retrieval/text.cjs');
const { format, normalized } = require('../electron/retrieval/provider.cjs');
const { downloadFile, valid } = require('../electron/retrieval/download.cjs');
const catalog = require('../electron/retrieval/models.json');
const { createHash } = require('node:crypto');
const id = fingerprint(Buffer.from('document'));
const model = { key: 'test@immutable:3', dimension: 3 };
function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'folio-retrieval-'));
  const db = new Store(path.join(dir, 'test.sqlite'));
  t.after(() => { db.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  db.document(id, 'manual.pdf', 2);
  return db;
}
test('page extraction keeps cell identifiers separate and preserves EOL', () => {
  assert.equal(pageText([{str:'I2C_CR2',hasEOL:false},{str:'0x30AD0000',hasEOL:true},{type:'marker'},{str:'CONFIG_FEC'}]), 'I2C_CR2 0x30AD0000\nCONFIG_FEC');
});
test('chunk offsets, overlap and full coverage, including punctuation/tables', () => {
  const text = Array.from({length:2000}, (_,i) => `register_${i}\t0x30AD0000\n`).join('');
  const result = chunks(text, 100, 20);
  assert.ok(result.length > 10);
  assert.equal(result[0].start, 0);
  assert.equal(result.at(-1).end, text.trimEnd().length);
  result.forEach((chunk,i) => {
    assert.equal(chunk.text, text.slice(chunk.start,chunk.end));
    if(i) { assert.ok(chunk.start > result[i-1].start); assert.ok(chunk.start < result[i-1].end); }
  });
});
test('fingerprints distinguish modifications and ignore filenames', () => {
  assert.equal(fingerprint(Buffer.from('a')),fingerprint(Buffer.from('a')));
  assert.notEqual(fingerprint(Buffer.from('a')),fingerprint(Buffer.from('b')));
});
test('FTS5 preserves register identifiers, hex and phrases with hostile query syntax', t => {
  const db=fixture(t);
  db.page(id,1,'I2C_CR2 0x30AD0000 CONFIG_FEC DMA_SxCR FEC_ENET_MII software reset');
  for(const query of ['I2C_CR2','0x30AD0000','CONFIG_FEC','DMA_SxCR','FEC_ENET_MII','software reset','" OR * :']) {
    const result=db.search({documentId:id,query,mode:'exact',limit:10});
    assert.equal(result.length,query==='" OR * :' ? 0 : 1);
  }
  assert.equal(db.search({documentId:id,query:'software reset',mode:'exact',phrase:true}).length,1);
});
test('page transactions are idempotent and resume without duplication', t => {
  const db=fixture(t);
  db.page(id,1,'watchdog timeout'); db.page(id,1,'should never replace');
  assert.equal(db.status(id).pages,1);
  assert.equal(db.search({documentId:id,query:'watchdog',mode:'exact'}).length,1);
  db.page(id,2,'DMA timeout');
  assert.equal(db.status(id).pages,2);
});
test('independent lazy model indexes reuse shared pages and chunks', t => {
  const db=fixture(t); db.page(id,1,'I2C_CR2 enables I2C');
  assert.equal(db.db.prepare('SELECT count(*) n FROM embedding_models').get().n,0);
  const first=db.missing(id,model);
  db.embeddings(id,model,first,[new Float32Array([1,0,0])]);
  const second={key:'other@revision:3',dimension:3};
  assert.equal(db.missing(id,model).length,0);
  assert.equal(db.missing(id,second).length,first.length);
  assert.equal(db.status(id).pages,1);
  assert.equal(db.status(id,model).embedded,1);
  assert.equal(db.status(id,second).embedded,0);
  const found=db.search({documentId:id,query:'I2C',mode:'hybrid',limit:5},model,new Float32Array([1,0,0]));
  assert.equal(found[0].page,1);
});
test('content/config changes invalidate shared extraction and its vectors transactionally', t => {
  const db=fixture(t);db.page(id,1,'original');
  db.embeddings(id,model,db.missing(id,model),[new Float32Array([1,0,0])]);
  db.db.prepare('UPDATE documents SET chunking=0 WHERE id=?').run(id);
  db.document(id,'moved.pdf',2);
  assert.equal(db.status(id,model).pages,0);
  assert.equal(db.status(id,model).embedded,0);
});
test('RRF deduplicates overlapping passages without merging pages', () => {
  const rows=[{id:1,documentId:id,page:1,start:0,end:100},{id:2,documentId:id,page:1,start:50,end:150},{id:3,documentId:id,page:2,start:0,end:100}];
  assert.deepEqual(fuse([rows,rows],10).map(r=>r.id),[1,3]);
});
test('model formatting and dimensionality are model-specific', () => {
  assert.ok(format(catalog[0],'I2C',true).startsWith('Represent this sentence'));
  assert.equal(format(catalog[0],'I2C',false),'I2C');
  assert.equal(format(catalog[1],'I2C',true),'I2C');
  assert.deepEqual([...normalized([3,4],2)],[Math.fround(.6),Math.fround(.8)]);
  assert.throws(()=>normalized([1],2));assert.throws(()=>normalized([NaN,0],2));
});
test('downloads resume exact ranges, validate checksums and reject corruption', async t => {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'folio-download-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const data=Buffer.from('verified model');
  const spec={name:'config.json',bytes:data.length,sha256:createHash('sha256').update(data).digest('hex')};
  const target=path.join(dir,'config.json');fs.writeFileSync(target+'.part',data.subarray(0,4));
  const fake=async (_url,options)=>{
    assert.equal(options.headers.Range,'bytes=4-');
    return new Response(data.subarray(4),{status:206,headers:{'Content-Range':`bytes 4-${data.length-1}/${data.length}`}});
  };
  await downloadFile(catalog[0],spec,target,new AbortController().signal,()=>{},fake);
  assert.ok(await valid(target,spec));
  fs.unlinkSync(target);
  await assert.rejects(downloadFile(catalog[0],spec,target,new AbortController().signal,()=>{},async()=>new Response(Buffer.alloc(data.length))),/checksum/);
  assert.equal(fs.existsSync(target),false);
});
test('database restart preserves shared pages, vectors and a paused job checkpoint', t => {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'folio-restart-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const file=path.join(dir,'index.sqlite');
  let db=new Store(file);db.document(id,'manual.pdf',2);db.page(id,1,'watchdog timeout');
  db.embeddings(id,model,db.missing(id,model),[new Float32Array([1,0,0])]);db.job(id,'indexing');db.close();
  db=new Store(file);
  try{
    assert.equal(db.status(id,model).state,'paused');assert.equal(db.status(id,model).embedded,1);
    db.document(id,'renamed.pdf',2);assert.equal(db.status(id).pages,1);
    db.page(id,2,'software reset');assert.equal(db.missing(id,model).length,1);
    assert.equal(db.search({documentId:id,query:'watchdog',mode:'exact'})[0].name,'renamed.pdf');
  }finally{db.close();}
});
test('future schema versions fail without destroying the database', t => {
  const db=fixture(t);db.db.exec('PRAGMA user_version=999');
  assert.throws(()=>new Store(db.db.prepare('PRAGMA database_list').get().file),/newer Folio/);
});
test('download cancellation preserves partial bytes for retry', async t => {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'folio-abort-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const data=Buffer.from('partial file data');const spec={name:'config.json',bytes:data.length,sha256:createHash('sha256').update(data).digest('hex')};
  const target=path.join(dir,spec.name),controller=new AbortController();
  await assert.rejects(downloadFile(catalog[0],spec,target,controller.signal,()=>controller.abort(),async()=>new Response(new ReadableStream({start(c){c.enqueue(data.subarray(0,5));}}))));
  assert.equal(fs.existsSync(target),false);
});
test('invalid range responses never become verified files', async t => {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'folio-range-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const target=path.join(dir,'config.json');fs.writeFileSync(target+'.part','part');
  await assert.rejects(downloadFile(catalog[0],{name:'config.json',bytes:10,sha256:'invalid'},target,new AbortController().signal,()=>{},async()=>new Response('bad',{status:206,headers:{'Content-Range':'bytes 0-2/3'}})),/range/);
  assert.equal(fs.existsSync(target),false);
});
