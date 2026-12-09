// Exercise the component's event/state contract with deterministic hooks and a fake API; no browser or DB writes.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const {createRequire} = require('node:module');
const frontend = createRequire(path.resolve(__dirname, '../v0-prepfreex-frontend/package.json'));
const source = fs.readFileSync(path.resolve(__dirname, '../v0-prepfreex-frontend/components/jee-main-exam.tsx'), 'utf8');
const code = frontend('typescript').transpileModule(source,{compilerOptions:{module:frontend('typescript').ModuleKind.CommonJS,jsx:frontend('typescript').JsxEmit.React}}).outputText;
const storage=new Map();
let now=1000000,fail=false,seconds=10800,submits=0;
const writes=[];
const apiClient={getAssessmentStatus:async()=>({remaining_seconds:seconds}),saveResponse:async(id,uid,payload)=>{if(fail){fail=false;throw Error('Save failed');}writes.push({uid,payload});}};
const questions=['Physics','Chemistry','Mathematics'].flatMap(subject=>Array.from({length:25},(_,i)=>({question_uid:subject+i,subject,type:i<20?'single':'numerical'})));
function mount(){
  const hooks=[],effects=[],timers=[];let cursor=0,dirty=true,tree;
  const react={
    createElement:(type,props,...children)=>({type,props:{...props,children}}),
    useState(initial){const i=cursor++;if(!(i in hooks))hooks[i]=typeof initial==='function'?initial():initial;return[hooks[i],value=>{const next=typeof value==='function'?value(hooks[i]):value;if(next!==hooks[i]){hooks[i]=next;dirty=true;}}];},
    useRef(value){const i=cursor++;return hooks[i]??(hooks[i]={current:value});},
    useEffect(effect,deps){const i=cursor++;if(!hooks[i]||deps.some((v,n)=>v!==hooks[i].deps[n])){hooks[i]?.cleanup?.();hooks[i]={deps};effects.push(()=>{hooks[i].cleanup=effect();});}},
  };
  const scope={React:react,exports:{},require:name=>name==='react'?react:{apiClient},Date:{now:()=>now},localStorage:{getItem:key=>storage.get(key)??null,setItem:(key,value)=>storage.set(key,value),removeItem:key=>storage.delete(key)},window:{setInterval:(fn,ms)=>{timers.push({fn,ms});return timers.length;},addEventListener(){},removeEventListener(){}},clearInterval(){}};
  vm.runInNewContext(code,scope);
  const props={assessmentId:'fixture',questions,candidate:'Test Candidate',onSubmit:async()=>{submits++;return true;},renderQuestion:(i,value,change)=>({type:'fixture-input',props:{i,value,change}})};
  const render=()=>{let limit=30;do{dirty=false;cursor=0;tree=scope.exports.JeeMainExam(props);while(effects.length)effects.shift()();assert.ok(--limit,'Effect loop');}while(dirty);return tree;};
  const nodes=()=>{const result=[];const walk=node=>{if(Array.isArray(node))node.forEach(walk);else if(node&&typeof node==='object'){result.push(node);walk(node.props?.children);}};walk(render());return result;};
  const text=node=>Array.isArray(node)?node.map(text).join(''):node&&typeof node==='object'?text(node.props?.children):String(node??'');
  const find=(type,label)=>nodes().find(n=>n.type===type&&(n.props['aria-label']===label||text(n)===label));
  render();
  return{render,nodes,find,scope,timers,input:()=>nodes().find(n=>n.type==='fixture-input'),click:async label=>{const b=find('button',label);assert.ok(b,'Missing '+label);assert.ok(!b.props.disabled,'Disabled '+label);await b.props.onClick();render();},settle:async()=>{await Promise.resolve();await Promise.resolve();render();},unmount:()=>hooks.forEach(h=>h?.cleanup?.())};
}
(async()=>{
  let app=mount();await app.settle();
  const palette=app.scope.exports.paletteState;
  assert.deepEqual([palette(false,'',false),palette(true,'',false),palette(true,'A',false),palette(true,'',true),palette(true,'0',true)],['not-visited','not-answered','answered','review','answered-review']);
  app.input().props.change('C');app.render();
  await app.click('Question 3: Not visited');assert.equal(writes.length,0,'Palette must not autosave drafts');
  await app.click('Question 1: Not answered');await app.click('Save & Next');assert.equal(writes[0].payload.selected_option,'C');
  app.input().props.change('B');app.render();await app.click('Mark for Review & Next');assert.equal(writes[1].payload.is_marked_review,true);
  await app.click('Section B (5 Numerical)');await app.click('0');await app.click('Save & Next');assert.equal(writes.at(-1).payload.numerical_entered,0);
  const failedIndex=app.input().props.i;app.input().props.change('42');app.render();fail=true;
  await app.click('Save & Next');assert.equal(app.input().props.i,failedIndex,'Failed save must not navigate');assert.equal(app.input().props.value,'42');
  app.unmount();app=mount();await app.settle();assert.equal(app.input().props.i,failedIndex);assert.equal(app.input().props.value,'42','Refresh must restore unsaved draft');
  app.unmount();seconds=0;app=mount();await app.settle();
  now+=1000;await app.timers.find(t=>t.ms===1000).fn();await app.settle();
  await app.timers.find(t=>t.ms===1000).fn();await app.settle();assert.equal(submits,1,'Expiry submits once');
  console.log('CBT state checks passed: palette, explicit save, review, zero, save failure, refresh, expiry.');
})().catch(e=>{console.error(e);process.exitCode=1;});
