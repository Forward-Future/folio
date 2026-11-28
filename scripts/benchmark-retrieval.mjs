// Deterministic retrieval fixture; pass FOLIO_BENCHMARK_PAGES=7000 for a large synthetic PDF.
// Real manuals require separately reviewed relevance labels; this fixture is not a quality claim for them.
import assert from 'node:assert/strict';
import { _electron as electron } from 'playwright-core';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import { mkdtempSync, mkdirSync, cpSync, rmSync, writeFileSync, statSync } from 'node:fs';
import { tmpdir, cpus } from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { performance } from 'node:perf_hooks';
import { electronPath } from './electron-path.mjs';
import { readerPage } from './reader-page.mjs';
const require=createRequire(import.meta.url);
const {fingerprint}=require('../electron/retrieval/text.cjs');
const temp=mkdtempSync(path.join(tmpdir(),'folio-benchmark-'));
const profile=path.join(temp,'profile');mkdirSync(path.join(profile,'retrieval'),{recursive:true});
if(process.env.FOLIO_MODEL_FIXTURE)cpSync(process.env.FOLIO_MODEL_FIXTURE,path.join(profile,'retrieval/models'),{recursive:true});
const doc=await PDFDocument.create();const font=await doc.embedFont(StandardFonts.Helvetica);
const texts=[
  'I2C_CR2 enables the I2C peripheral. Address 0x30AD0000. Set the peripheral enable bit.',
  'Recover from an Ethernet DMA timeout by resetting the DMA controller. CONFIG_FEC FEC_ENET_MII.',
  'A watchdog timeout triggers a software reset of the processor. Configure the reset controller for a software reset.',
  'The PCIe BAR register configures the memory mapping of peripheral address regions.',
];
const pages=Number(process.env.FOLIO_BENCHMARK_PAGES||texts.length);
for(let i=0;i<pages;i++)doc.addPage([800,600]).drawText(texts[i]||`Mechanical assembly fastener torque and inspection procedure. Part ${i+1}.`,{x:20,y:500,font,size:10});
const data=await doc.save(),documentId=fingerprint(data);
const labels=[
 {query:'How to recover from an Ethernet DMA timeout?',pages:[2]},
 {query:'Which register enables the I2C peripheral?',pages:[1]},
 {query:'How does the processor configure a software reset?',pages:[3]},
 {query:'What happens when a watchdog timeout occurs?',pages:[3]},
 {query:'Where is the PCIe BAR memory mapping configured?',pages:[4]},
];
function metrics(found,relevant){
 const first=found.findIndex(r=>relevant.includes(r.page));
 const recall=k=>new Set(found.slice(0,k).filter(r=>relevant.includes(r.page)).map(r=>r.page)).size/relevant.length;
 const dcg=found.slice(0,10).reduce((s,r,i)=>s+(relevant.includes(r.page)?1/Math.log2(i+2):0),0);
 const ideal=relevant.slice(0,10).reduce((s,_,i)=>s+1/Math.log2(i+2),0);
 return {recall5:recall(5),recall10:recall(10),mrr10:first<0||first>=10?0:1/(first+1),ndcg10:dcg/ideal};
}
const env={...process.env,FOLIO_TEST_USER_DATA:profile,FOLIO_TEST_HIDDEN:'1'};delete env.ELECTRON_RUN_AS_NODE;
const app=await electron.launch({executablePath:electronPath(env),args:[path.resolve(import.meta.dirname,'..'),'--mute-audio'],env});
const report={dataset:'synthetic technical passages; manually assigned page labels',pages,bytes:data.length,cpu:cpus()[0].model,models:[],readerResponseMs:[],peakWorkingSetMB:0,peakTotalWorkingSetMB:0};
const memory=setInterval(async()=>{
 try{const sizes=await app.evaluate(({app})=>{const metrics=app.getAppMetrics();return {worker:Math.max(0,...metrics.filter(p=>p.name==='Folio local search').map(p=>p.memory.workingSetSize/1024)),total:metrics.reduce((s,p)=>s+p.memory.workingSetSize/1024,0)};});report.peakWorkingSetMB=Math.max(report.peakWorkingSetMB,sizes.worker);report.peakTotalWorkingSetMB=Math.max(report.peakTotalWorkingSetMB,sizes.total);}catch{}
},200);
try{
 const page=readerPage(await app.firstWindow());await page.getByRole('button',{name:/Try a sample/}).waitFor();
 const opened=performance.now();
 await app.evaluate(({BrowserWindow},bytes)=>BrowserWindow.getAllWindows()[0].webContents.send('folio:open-file',{name:'benchmark.pdf',data:Buffer.from(bytes)}),[...data]);
 await page.locator('.textLayer span:not(.markedContent)').first().waitFor();report.openMs=performance.now()-opened;
 const catalog=await page.evaluate(()=>window.folioDesktop.retrieval.catalog());
 for(const model of [null,...catalog.models.filter(m=>m.state==='ready'&&m.enabled)]){
  await page.evaluate(s=>window.folioDesktop.retrieval.configure(s),catalog.settings);
  const start=performance.now();
  await page.evaluate(({documentId,bytes,model})=>window.folioDesktop.retrieval.index({documentId,name:'benchmark.pdf',data:new Uint8Array(bytes),model}),{documentId,bytes:[...data],model:model?.id});
  let sample=0;
  for(;;){
   const status=await page.evaluate(({documentId,model})=>window.folioDesktop.retrieval.status(documentId,model),{documentId,model:model?.id});
   if(status.state==='failed')throw new Error(status.error);
   if(status.state==='complete')break;
   if(sample++%10===0){const tick=performance.now();const n=sample%2?2:1;await page.getByRole('textbox',{name:'Page number',exact:true}).fill(String(n));await page.getByRole('textbox',{name:'Page number',exact:true}).press('Enter');report.readerResponseMs.push(performance.now()-tick);}
   await new Promise(r=>setTimeout(r,100));
  }
  const indexMs=performance.now()-start;
  for(const mode of model?['semantic','hybrid']:['exact']){
   const runs=[];
   if(model && mode==='semantic')await page.evaluate(s=>window.folioDesktop.retrieval.configure(s),{...catalog.settings,threads:1});
   for(let iteration=0;iteration<2;iteration++)for(const label of labels){
    const before=performance.now();
    const results=await page.evaluate(req=>window.folioDesktop.retrieval.search(req),{id:crypto.randomUUID(),documentId,model:model?.id,mode,query:label.query,scope:'document',limit:10});
    runs.push({query:label.query,iteration,latencyMs:performance.now()-before,...metrics(results,label.pages)});
   }
   const mean=field=>runs.reduce((s,r)=>s+r[field],0)/runs.length;
   report.models.push({model:model?.id||'none',mode,indexMs,recall5:mean('recall5'),recall10:mean('recall10'),mrr10:mean('mrr10'),ndcg10:mean('ndcg10'),firstQueryMs:runs[0].latencyMs,warmMeanMs:runs.slice(5).reduce((s,r)=>s+r.latencyMs,0)/5});
  }
 }
 report.databaseBytes=['search.sqlite','search.sqlite-wal'].reduce((sum,name)=>sum+(statSync(path.join(profile,'retrieval',name),{throwIfNoEntry:false})?.size||0),0);
 const output=process.env.FOLIO_BENCHMARK_REPORT||path.resolve('release/retrieval-benchmark.json');mkdirSync(path.dirname(output),{recursive:true});writeFileSync(output,JSON.stringify(report,null,2)+'\n');console.log(JSON.stringify(report,null,2));
 assert.equal(report.models[0].mode,'exact');
}finally{clearInterval(memory);await app.close();rmSync(temp,{recursive:true,force:true});}
