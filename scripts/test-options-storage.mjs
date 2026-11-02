import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { createContext, runInContext } from 'node:vm';
import { createHash } from 'node:crypto';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
const out=dirname(fileURLToPath(import.meta.url));
const sourceRoot=process.argv[2] || join(out,'..','src','extension');
const sources=Object.fromEntries(['settings.js','options.js'].map(name=>[name,readFileSync(join(sourceRoot,name),'utf8')]));
class Element {
  constructor(){this.value='';this.checked=false;this.textContent='';this.hidden=false;this.disabled=false;this.dataset={};this.listeners=new Map();this.children=[];this.selectors=new Map();this.classList={contains:()=>false};}
  addEventListener(event,handler){this.listeners.set(event,handler);}
  async dispatch(event){const handler=this.listeners.get(event);if(!handler)throw new Error('missing synthetic event '+event);await handler({target:this});}
  querySelector(selector){if(!this.selectors.has(selector))this.selectors.set(selector,new Element());return this.selectors.get(selector);}
  appendChild(child){this.children.push(child);}
  cloneNode(){return new Element();}
  getAttribute(){return '';}
  set innerHTML(value){this.children=[];}
}
function fixture(kind,failFirstRead){
 const original={schemaVersion:2,enabled:false,containerRule:{enabled:false,template:'[Stored synthetic] '},urlRulesEnabled:false,urlRules:[{id:'saved-synthetic-rule',enabled:true,match:'https://example.test/*',template:'[Saved] '}]};
 const stored=structuredClone(original);let writes=0,reads=0,messages=0,permissions=0;
 const api={runtime:{},i18n:{getMessage:name=>name},storage:{local:{}}};
 api.permissions={request:(_request,callback)=>{permissions++;if(callback)callback(true);else return Promise.resolve(true);}};
 if(kind==='browser'){
  api.storage.local.get=async()=>{reads++;if(failFirstRead&&reads===1)throw Error('synthetic storage read failure');return structuredClone(stored);};
  api.storage.local.set=async value=>{writes++;Object.assign(stored,structuredClone(value));};
  api.runtime.sendMessage=async()=>{messages++;};
 }else{
  api.storage.local.get=(_keys,cb)=>{reads++;if(failFirstRead&&reads===1)api.runtime.lastError={message:'synthetic storage read failure'};try{cb(api.runtime.lastError?undefined:structuredClone(stored));}finally{delete api.runtime.lastError;}};
  api.storage.local.set=(value,cb)=>{writes++;Object.assign(stored,structuredClone(value));cb();};
  api.runtime.sendMessage=(_message,cb)=>{messages++;cb();};
 }
 const elements=new Map();const documentListeners=new Map();
 const document={title:'',getElementById(id){if(!elements.has(id))elements.set(id,new Element());return elements.get(id);},querySelectorAll(){return[];},addEventListener(event,handler){documentListeners.set(event,handler);}};
 document.getElementById('ruleTemplate').content={firstElementChild:new Element()};
 const sandbox={document,[kind]:api,URL,console,setTimeout:()=>0,clearTimeout:()=>{}};
 const context=createContext(sandbox);runInContext(sources['settings.js'],context);runInContext(sources['options.js'],context);
 return {context,document,elements,original,stored,api,async start(){documentListeners.get('DOMContentLoaded')();await new Promise(resolve=>setImmediate(resolve));},counts(){return{reads,writes,messages,permissions};},status(){return document.getElementById('status').textContent;}};
}
const results=[];
for(const kind of ['browser','chrome']){
 for(const fail of [false,true]){
  for(const control of ['enabled','containerEnabled','containerTemplate','urlRulesEnabled','addRule']){
   const f=fixture(kind,fail);await f.start();const before=f.counts();const statusBefore=f.status();
   const element=f.document.getElementById(control);
   if(control==='addRule'){
    f.document.getElementById('newRuleMatch').value='https://second.example.test/*';
    f.document.getElementById('newRuleTemplate').value='[New] ';
    await element.dispatch('click');
   }else{
    if(control==='containerTemplate')element.value='[Changed] ';else element.checked=!element.checked;
    await element.dispatch('change');
   }
   const retained=f.stored.urlRules.some(r=>r.id==='saved-synthetic-rule');
   results.push({kind,readFailure:fail,control,before,after:f.counts(),statusBefore,statusAfter:f.status(),originalRuleRetained:retained,originalRuleCount:1,finalRuleCount:f.stored.urlRules.length,contractPass:retained});
  }
 }
}
const failed=results.filter(r=>!r.contractPass);const controlFailures=results.filter(r=>!r.readFailure&&!r.contractPass);
const receipt={sourceRoot,sourceHashes:Object.fromEntries(Object.entries(sources).map(([name,text])=>[name,createHash('sha256').update(readFileSync(join(sourceRoot,name))).digest('hex')])),scenario:'actual fixed-A2 settings.js + unchanged options.js, DOMContentLoaded -> async load/render -> actual registered change/click handler -> saveSettings -> storageSet; synthetic storage only',results,summary:{cases:results.length,contractFailures:failed.length,successfulReadNegativeControlFailures:controlFailures.length,readFailureCasesWithZeroAutomaticMigrationWrites:results.filter(r=>r.readFailure&&r.before.writes===0).length},limitations:['DOM fake/VM does not prove browser rendering, accessibility or real extension runtime behavior.','Successful current-schema settings only: concurrent successful writers, failed writes and future-schema save are outside scope.','No source/canonical/worktree edit; no browser/real storage/API used.']};
console.log(JSON.stringify(receipt.summary));
if(controlFailures.length)throw new Error('negative controls failed');
assert.equal(failed.length,0,'saved rules survive all twenty real-event scenarios');
for(const kind of ['browser','chrome']){
 const f=fixture(kind,true);await f.start();
 assert.equal(f.document.getElementById('settingsControls').disabled,true);
 assert.equal(f.document.getElementById('retrySettings').hidden,false);
 assert.equal(f.status(),'optionsSettingsLoadError');
 const row=new Element();row.dataset.ruleId='saved-synthetic-rule';row.querySelector('.rule-match').value='https://changed.example.test/*';row.querySelector('.rule-template').value='[Changed] ';
 f.context.syntheticRow=row;f.context.syntheticSettings=structuredClone(f.original);
 for(const expression of ['saveSettings(syntheticSettings)','saveBaseSettings()','saveRule(syntheticRow)','deleteRule(syntheticRow)','moveRule(syntheticRow,1)','addRule()','fillFromCurrentTab()'])await runInContext(expression,f.context);
 assert.deepEqual(f.counts(),{reads:1,writes:0,messages:0,permissions:0},`${kind} programmatic handlers cannot bypass disabled`);
 assert.equal(f.status(),'optionsSettingsLoadError');
 f.document.getElementById('containerTemplate').value='[Do not replay] ';
 await f.document.getElementById('retrySettings').dispatch('click');
 assert.equal(f.counts().reads,2);
 assert.equal(f.counts().writes,0,'retry only reads');
 assert.equal(f.document.getElementById('containerTemplate').value,'[Stored synthetic] ');
 assert.equal(f.document.getElementById('settingsControls').disabled,false);
 assert.equal(f.document.getElementById('retrySettings').hidden,true);
 assert.equal(f.status(),'');
 f.document.getElementById('enabled').checked=true;
 await f.document.getElementById('enabled').dispatch('change');
 assert.equal(f.counts().writes,1);
 assert.equal(f.stored.urlRules[0].id,'saved-synthetic-rule');
 assert.equal(f.stored.containerRule.template,'[Stored synthetic] ');
 const loading=fixture(kind,false);let resolveRead;const deferred=new Promise(resolve=>{resolveRead=resolve;});
 if(kind==='browser')loading.api.storage.local.get=()=>deferred;
 else loading.api.storage.local.get=(_keys,callback)=>{void deferred.then(callback);};
 await loading.start();
 assert.equal(loading.document.getElementById('settingsControls').disabled,true);
 assert.equal(loading.status(),'optionsSettingsLoading');
 await loading.document.getElementById('enabled').dispatch('change');
 await runInContext('fillFromCurrentTab()',loading.context);
 assert.equal(loading.counts().writes,0);
 assert.equal(loading.counts().permissions,0);
 resolveRead(structuredClone(loading.original));await new Promise(resolve=>setImmediate(resolve));
 assert.equal(loading.document.getElementById('settingsControls').disabled,false);
 for(const initial of [{},{enabled:false,format:'[{name}] Synthetic '}]){
  const migration=fixture(kind,false);
  if(kind==='browser')migration.api.storage.local.get=async()=>structuredClone(initial);
  else migration.api.storage.local.get=(_keys,callback)=>callback(structuredClone(initial));
  await migration.start();
  assert.equal(migration.counts().writes,1,`${kind} strict successful empty/v1 read still migrates`);
  assert.equal(migration.stored.schemaVersion,2);
  assert.equal(migration.document.getElementById('settingsControls').disabled,false);
  if(initial.format)assert.equal(migration.stored.containerRule.template,'[{container}] Synthetic ');
 }
}
const missing={URL};runInContext(sources['settings.js'],createContext(missing));
await assert.rejects(missing.TTPSettings.loadSettings({requireSuccessfulRead:true}));
assert.equal((await missing.TTPSettings.loadSettings()).schemaVersion,2,'default content fallback stays compatible');
console.log('Passed: 20 event cases, blocked programmatic save/permission paths, loading guard, retry recovery and default fallback.');
