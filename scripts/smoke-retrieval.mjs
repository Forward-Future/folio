import assert from 'node:assert/strict';
import { _electron as electron } from 'playwright-core';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import { mkdtempSync, writeFileSync, rmSync, cpSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { electronPath } from './electron-path.mjs';
import { readerPage } from './reader-page.mjs';
const require = createRequire(import.meta.url);
const { fingerprint } = require('../electron/retrieval/text.cjs');
const temp = mkdtempSync(path.join(tmpdir(), 'folio-search-smoke-'));
const profile = path.join(temp, 'profile');
if (process.env.FOLIO_MODEL_FIXTURE) {
  mkdirSync(path.join(profile, 'retrieval'), { recursive: true });
  cpSync(process.env.FOLIO_MODEL_FIXTURE, path.join(profile, 'retrieval/models'), { recursive: true });
}
if (process.env.FOLIO_DOWNLOAD_FIXTURE) {
  mkdirSync(path.join(profile, 'retrieval'), { recursive: true });
  cpSync(process.env.FOLIO_DOWNLOAD_FIXTURE, path.join(profile, 'retrieval/downloads'), { recursive: true });
}
const doc = await PDFDocument.create();
const font = await doc.embedFont(StandardFonts.Courier);
const passages = [
  'The I2C_CR2 register enables the I2C peripheral at 0x30AD0000.',
  'Recover from an Ethernet DMA timeout by resetting the DMA controller. CONFIG_FEC FEC_ENET_MII',
  'A watchdog timeout triggers a software reset of the processor.',
  'The PCIe BAR register configures the memory mapping for the peripheral.',
];
for (const text of passages) doc.addPage([800, 600]).drawText(text, { x: 20, y: 500, font, size: 10 });
const data = await doc.save();
const file = path.join(temp, 'technical.pdf');writeFileSync(file, data);
const documentId = fingerprint(data);
const env = { ...process.env, FOLIO_TEST_USER_DATA: profile, FOLIO_TEST_HIDDEN: '1' };
delete env.ELECTRON_RUN_AS_NODE;
const executablePath = electronPath(env);
let app;
async function launch() {
  app = await electron.launch({executablePath,args:[process.env.FOLIO_TEST_ASAR || path.resolve(import.meta.dirname,'..'),'--mute-audio',...(process.platform==='linux' && process.getuid?.()===0?['--no-sandbox']:[])],env,timeout:60000});
  app.process().stderr.on('data', data => { if (String(data).includes('[local search]') || process.env.FOLIO_TEST_VERBOSE === '1') process.stderr.write(data); });
  return readerPage(await app.firstWindow());
}
async function selectPdfText(page,text) {
  await page.evaluate(text=>{
    const walker=document.createTreeWalker(document.querySelector('.pdfViewer'),NodeFilter.SHOW_TEXT);
    let node;
    while(node=walker.nextNode()) {
      if(!node.parentElement.closest('.textLayer'))continue;
      const offset=node.textContent.indexOf(text);
      if(offset<0)continue;
      const range=document.createRange();range.setStart(node,offset);range.setEnd(node,offset+text.length);
      const selection=window.getSelection();selection.removeAllRanges();selection.addRange(range);return;
    }
    throw new Error('PDF text not found: '+text);
  },text);
}
async function until(fn, predicate, timeout=30000) {
  const deadline=Date.now()+timeout;
  for(;;) { const result=await fn(); if(predicate(result))return result; if(Date.now()>deadline)throw new Error('Timed out: '+JSON.stringify(result)); await new Promise(r=>setTimeout(r,100)); }
}
try {
  let page = await launch();
  await page.getByRole('button',{name:/Try a sample/}).waitFor();
  assert.equal(await app.evaluate(({app})=>app.getAppMetrics().filter(p=>p.name==='Folio local search').length),0,'startup must not start retrieval');
  await app.evaluate(({BrowserWindow},bytes)=>BrowserWindow.getAllWindows()[0].webContents.send('folio:open-file',{name:'technical.pdf',data:Buffer.from(bytes)}),[...data]);
  await page.locator('.textLayer span').first().waitFor();
  assert.equal(await app.evaluate(({app})=>app.getAppMetrics().filter(p=>p.name==='Folio local search').length),0,'opening a PDF must not start retrieval');
  await selectPdfText(page,'I2C_CR2');
  await page.keyboard.press(process.platform==='darwin'?'Meta+f':'Control+f');
  assert.equal(await page.getByRole('textbox',{name:'Find in document'}).inputValue(),'I2C_CR2');
  await page.locator('.search-result-list button').first().waitFor();
  assert.equal(await app.evaluate(({app})=>app.getAppMetrics().filter(p=>p.name==='Folio local search').length),0,'normal find must not start retrieval');
  const basicPanel=page.getByRole('complementary',{name:'Find in document',exact:true});
  await basicPanel.waitFor();
  assert.ok(await basicPanel.evaluate(el=>!el.closest('main')),'basic find is a sidebar beside the reader');
  const basicField=page.getByRole('textbox',{name:'Find in document'});
  await basicField.fill('THE');
  await basicPanel.getByTitle('Match case',{exact:true}).click();
  await until(()=>basicPanel.locator('.search-status').innerText(),text=>text==='No results');
  await basicPanel.getByTitle('Match case',{exact:true}).click();
  await until(()=>basicPanel.locator('.search-result-list button').count(),n=>n===4);
  const match=await basicPanel.locator('.search-status').innerText();
  await basicField.press('Enter');
  await until(()=>basicPanel.locator('.search-status').innerText(),text=>text!==match&&/of/.test(text));
  await basicField.press('Shift+Enter');
  await until(()=>basicPanel.locator('.search-status').innerText(),text=>text===match);
  await basicPanel.getByTitle('Whole words',{exact:true}).click();
  assert.equal(await basicPanel.getByTitle('Whole words',{exact:true}).getAttribute('aria-pressed'),'true');
  const basicBounds=await app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()[0].getBounds());
  await app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()[0].setSize(1100,500));
  const basicResults=basicPanel.getByRole('region',{name:'Search results'});
  await until(()=>basicResults.evaluate(el=>el.scrollHeight>el.clientHeight),value=>value);
  const basicPosition=await basicField.boundingBox();
  await basicResults.evaluate(el=>{el.scrollTop=el.scrollHeight;});
  assert.ok(Math.abs((await basicField.boundingBox()).y-basicPosition.y)<2,'basic search input stays fixed while results scroll');
  await app.evaluate(({BrowserWindow},bounds)=>BrowserWindow.getAllWindows()[0].setSize(bounds.width,bounds.height),basicBounds);
  await until(()=>basicPanel.locator('.search-result-list button').count(),n=>n===4);
  mkdirSync(path.resolve('release/smoke'),{recursive:true});
  await page.screenshot({path:path.resolve('release/smoke/basic-search-sidebar.png')});
  console.log('ok basic find sidebar, case/word options, Enter navigation and fixed query field');
  await selectPdfText(page,'0x30AD0000');
  await page.keyboard.press(process.platform==='darwin'?'Meta+f':'Control+f');
  await until(()=>page.getByRole('textbox',{name:'Find in document'}).inputValue(),q=>q==='0x30AD0000');
  console.log('ok zero-AI startup, PDF rendering and normal find with selected text');
  await selectPdfText(page,'I2C_CR2');
  await page.keyboard.press(process.platform==='darwin'?'Meta+Shift+f':'Control+Shift+f');
  const panel=page.getByRole('complementary',{name:'Semantic search',exact:true});
  await panel.waitFor();
  assert.equal(await page.getByRole('textbox',{name:'Find in document'}).count(),0);
  assert.ok(await page.getByRole('searchbox',{name:'Search passages'}).evaluate(el=>el===document.activeElement));
  assert.equal(await page.getByRole('searchbox',{name:'Search passages'}).inputValue(),'I2C_CR2');
  await page.getByRole('searchbox',{name:'Search passages'}).fill('');
  await page.getByRole('combobox',{name:'Search mode'}).selectOption('exact');

  await page.getByRole('button',{name:'Index document',exact:true}).click();
  await until(()=>page.evaluate(id=>window.folioDesktop.retrieval.status(id),documentId),s=>{if(s.state==='failed')throw new Error(s.error);return s.state==='complete';});
  const field=page.getByRole('searchbox',{name:'Search passages'});
  const shots=path.resolve('release/smoke');mkdirSync(shots,{recursive:true});
  await page.screenshot({path:path.join(shots,'semantic-search-options.png')});
  const beforeTyping=await field.boundingBox();
  await field.fill('CONFIG_FEC');
  await page.getByRole('button',{name:'Locate passage on page 2'}).click();
  await until(()=>page.getByRole('textbox',{name:'Page number',exact:true}).inputValue(),v=>v==='2');
  await page.locator('.page[data-page-number="2"] .textLayer .highlight').first().waitFor();
  assert.equal(await page.getByRole('combobox',{name:'Search mode'}).count(),0,'typing hides the configuration');
  const afterTyping=await field.boundingBox();
  assert.ok(Math.abs(afterTyping.y-beforeTyping.y)<2,'the search field stays fixed at the bottom');
  await page.screenshot({path:path.join(shots,'semantic-search-results.png')});
  const bounds=await app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()[0].getBounds());
  await app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()[0].setSize(1100,500));
  await field.fill('the');
  await until(()=>panel.locator('.semantic-results button').count(),n=>n===4);
  const body=panel.locator('.semantic-body');
  assert.ok(await body.evaluate(el=>el.scrollHeight>el.clientHeight),'results scroll inside the sidebar');
  const beforeScroll=await field.boundingBox();
  await body.evaluate(el=>{el.scrollTop=el.scrollHeight;});
  assert.ok(Math.abs((await field.boundingBox()).y-beforeScroll.y)<2,'scrolling results does not move the query field');
  await app.evaluate(({BrowserWindow},bounds)=>BrowserWindow.getAllWindows()[0].setSize(bounds.width,bounds.height),bounds);
  await selectPdfText(page,'FEC_ENET_MII');
  await page.keyboard.press(process.platform==='darwin'?'Meta+Shift+f':'Control+Shift+f');
  await until(()=>field.inputValue(),q=>q==='FEC_ENET_MII');
  await page.getByRole('button',{name:'Locate passage on page 2'}).waitFor();
  console.log('ok selected PDF text pre-fills both shortcuts, including already-open panels');
  await page.getByRole('button',{name:'Search options',exact:true}).click();
  await page.getByRole('combobox',{name:'Search mode'}).waitFor();
  assert.equal(await field.inputValue(),'FEC_ENET_MII','opening options preserves the query');
  await field.fill('');
  await page.getByRole('combobox',{name:'Search mode'}).waitFor();
  await page.getByRole('button',{name:'Close semantic search',exact:true}).click();
  await page.getByRole('button',{name:/Semantic search \(/}).click();
  await panel.waitFor();
  await page.getByRole('button',{name:'Ask AI',exact:true}).click();
  assert.equal(await panel.count(),0,'the two right panels share the same space');
  await page.keyboard.press(process.platform==='darwin'?'Meta+Shift+f':'Control+Shift+f');
  await panel.waitFor();
  assert.equal(await page.getByRole('complementary',{name:'Ask AI',exact:true}).count(),0);
  await field.fill('temporary query');
  await field.press('Escape');
  assert.equal(await panel.count(),0);
  await page.keyboard.press(process.platform==='darwin'?'Meta+f':'Control+f');
  await page.getByRole('textbox',{name:'Find in document'}).waitFor();
  assert.equal(await panel.count(),0,'normal find stays independent');
  await page.keyboard.press(process.platform==='darwin'?'Meta+Shift+f':'Control+Shift+f');
  await panel.waitFor();
  await field.fill('');
  console.log('ok dedicated icon/shortcut, fixed composer, automatic results and configuration visibility');
  console.log('ok persistent FTS5 extraction, identifier search and page navigation');
  const status=await page.evaluate(id=>window.folioDesktop.retrieval.status(id),documentId);
  assert.equal(status.pages,4);
  if(process.env.FOLIO_TEST_MODELS==='1') {
    await page.getByRole('button',{name:'Manage embedding models'}).click();
    const settings=page.getByRole('dialog',{name:'Settings'});
    for(const [id,name] of [['bge-small-en-v1.5','BGE Small EN v1.5'],['all-MiniLM-L6-v2','all-MiniLM-L6-v2'],...(process.env.FOLIO_TEST_ALL_MODELS === '1' ? [['embeddinggemma-300m','EmbeddingGemma 300M'],['qwen3-embedding-0.6b','Qwen3 Embedding 0.6B']] : [])]) {
      const card=settings.locator('.embedding-model').filter({hasText:name});
      if (await card.getByRole('checkbox').count()) await card.getByRole('checkbox').check();
      if (await card.getByRole('button',{name:'Install',exact:true}).count()) await card.getByRole('button',{name:'Install',exact:true}).click();
      await until(()=>page.evaluate(()=>window.folioDesktop.retrieval.catalog()),c=>{
        const m=c.models.find(m=>m.id===id);
        if(m.state==='failed')throw new Error(m.error);
        return m.state==='ready';
      },600000);
      await page.evaluate(async({id,documentId})=>window.folioDesktop.retrieval.index({documentId,name:'technical.pdf',model:id}),{id,documentId});
      await until(()=>page.evaluate(({documentId,id})=>window.folioDesktop.retrieval.status(documentId,id),{documentId,id}),s=>{
        if(s.state==='failed')throw new Error(s.error);
        return s.state==='complete'&&s.embedded===s.chunks;
      },180000);
      assert.equal((await page.evaluate(id=>window.folioDesktop.retrieval.status(id),documentId)).pages,4);
      const config=await page.evaluate(()=>window.folioDesktop.retrieval.catalog());
      await page.evaluate(s=>window.folioDesktop.retrieval.configure(s),{...config.settings,offline:true});
      for(const mode of ['semantic','hybrid']) {
        const results=await page.evaluate(({documentId,id,mode})=>window.folioDesktop.retrieval.search({id:crypto.randomUUID(),documentId,model:id,mode,scope:'document',limit:5,query:'How to recover from an Ethernet DMA timeout?'}),{documentId,id,mode});
        assert.equal(results[0].page,2,`${name} ${mode}`);
      }
      if (['embeddinggemma-300m','qwen3-embedding-0.6b'].includes(id)) {
        const found = await page.evaluate(({documentId,id})=>window.folioDesktop.retrieval.search({id:crypto.randomUUID(),documentId,model:id,mode:'semantic',scope:'document',limit:5,query:'Come recuperare dopo un timeout del DMA Ethernet?'}),{documentId,id});
        assert.equal(found[0].page,2,'Italian queries against English passages');
      }
      await page.evaluate(s=>window.folioDesktop.retrieval.configure(s),{...config.settings,offline:false});
      console.log('ok verified model installation and offline retrieval:',name);
    }
    await settings.getByRole('button',{name:'Close',exact:true}).click();
    await page.getByRole('combobox',{name:'Search mode'}).selectOption('semantic');
    await page.getByRole('combobox',{name:'Embedding model'}).selectOption('bge-small-en-v1.5');
    await page.getByRole('searchbox',{name:'Search passages'}).fill('How do I recover an Ethernet DMA timeout?');
    await page.getByRole('searchbox',{name:'Search passages'}).press('Enter');
    await page.getByRole('button',{name:'Locate passage on page 2'}).first().click();
    assert.equal(await page.getByRole('textbox',{name:'Page number',exact:true}).inputValue(),'2');
    console.log('ok semantic search UI refreshes after model installation');
  }
  const largeDoc=await PDFDocument.create();const largeFont=await largeDoc.embedFont(StandardFonts.Helvetica);
  for(let i=0;i<1000;i++)largeDoc.addPage().drawText(`Persistent register table CONFIG_FEC page ${i+1}`,{x:20,y:700,font:largeFont,size:10});
  const largeBytes=await largeDoc.save(),largeId=fingerprint(largeBytes);
  await page.evaluate(({documentId,bytes})=>window.folioDesktop.retrieval.index({documentId,name:'resume.pdf',data:new Uint8Array(bytes)}),{documentId:largeId,bytes:[...largeBytes]});
  await until(()=>page.evaluate(id=>window.folioDesktop.retrieval.status(id),largeId),s=>s.pages>0);
  await page.evaluate(id=>window.folioDesktop.retrieval.pause(id),largeId);
  const paused=await until(()=>page.evaluate(id=>window.folioDesktop.retrieval.status(id),largeId),s=>s.state==='paused');
  assert.ok(paused.pages>0 && paused.pages<1000);
  const partial=await page.evaluate(documentId=>window.folioDesktop.retrieval.search({id:crypto.randomUUID(),documentId,query:'CONFIG_FEC',mode:'exact',limit:5,scope:'document'}),largeId);
  assert.ok(partial.length>0);
  console.log('ok pause and partial-index search');
  await app.close();app=null;
  page=await launch();
  await page.waitForFunction(() => !!window.folioDesktop?.retrieval);
  const resumed=await page.evaluate(id=>window.folioDesktop.retrieval.status(id),documentId);
  assert.equal(resumed.pages,4);assert.equal(resumed.chunks,status.chunks);
  console.log('ok indexes survive application restart');
  const checkpoint=await page.evaluate(id=>window.folioDesktop.retrieval.status(id),largeId);assert.equal(checkpoint.pages,paused.pages);
  await page.evaluate(({documentId,bytes})=>window.folioDesktop.retrieval.index({documentId,name:'resume.pdf',data:new Uint8Array(bytes)}),{documentId:largeId,bytes:[...largeBytes]});
  await page.evaluate(id=>window.folioDesktop.retrieval.cancelIndex(id),largeId);
  await until(()=>page.evaluate(id=>window.folioDesktop.retrieval.status(id),largeId),s=>s.state==='cancelled');
  await page.evaluate(({documentId,bytes})=>window.folioDesktop.retrieval.index({documentId,name:'resume.pdf',data:new Uint8Array(bytes)}),{documentId:largeId,bytes:[...largeBytes]});
  const completed=await until(()=>page.evaluate(id=>window.folioDesktop.retrieval.status(id),largeId),s=>s.state==='complete');
  assert.equal(completed.pages,1000);assert.equal(completed.chunks,1000);
  console.log('ok resume after restart without duplicate pages or chunks');
} finally { if(app)await app.close(); if(process.env.FOLIO_KEEP_TEST_PROFILE==='1')console.log('Profile:',profile);else rmSync(temp,{recursive:true,force:true}); }
