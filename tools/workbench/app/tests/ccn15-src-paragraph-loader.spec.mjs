import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';

// Fresh VM per test with a deterministic timer registry: nothing waits the real 60 s idle timeout.
function load(){
  const workers=[],timers=new Map();let timerId=0;
  class Worker {constructor(){workers.push(this);} postMessage(message){this.message=message;} terminate(){this.terminated=true;}}
  const context={document:{currentScript:{src:'https://example.test/paragraph-pdf.js'}},Worker,URL,File,Map,Uint8Array,ArrayBuffer,Promise,Error,
    setTimeout:(fn,ms)=>{timers.set(++timerId,{fn,ms});return timerId;},clearTimeout:id=>{timers.delete(id);}};
  vm.runInNewContext(readFileSync(new URL('../src/paragraph-pdf-loader.js',import.meta.url),'utf8'),context);
  return {api:context.FalsifyParagraphPdf,workers,timers};
}
const bytes=()=>new Uint8Array([37,80,68,70,45]);
const tick=()=>new Promise(resolve=>setImmediate(resolve));
const reply=(worker,result={})=>worker.onmessage({data:{id:worker.message.id,ok:true,result}});
const onlyTimer=timers=>{assert.equal(timers.size,1);const [timer]=timers.values();assert.equal(timer.ms,60000);return timer.fn;};

test('source loader isolates cancellation and rejects stale worker messages',async()=>{
  const {api,workers}=load();
  const controller=new AbortController();
  const first=api.inspectPage({file:bytes(),signal:controller.signal});
  const second=api.inspectPage({file:bytes()});
  await tick();assert.equal(workers.length,2);
  workers[1].onmessage({data:{id:workers[0].message.id,ok:true,result:{stale:true}}});
  controller.abort();await assert.rejects(first,{code:'aborted'});assert.equal(workers[0].terminated,true);assert.equal(workers[1].terminated,undefined);
  workers[1].onmessage({data:{id:workers[1].message.id,ok:true,result:{value:42}}});
  assert.equal((await second).value,42);assert.equal(workers[1].terminated,undefined,'a healthy finished worker is parked, not terminated');
});

test('sequential requests reuse the parked worker, including after a structured app error',async()=>{
  const {api,workers,timers}=load();
  const first=api.inspectPage({file:bytes()});await tick();reply(workers[0],{n:1});assert.equal((await first).n,1);
  assert.equal(workers[0].terminated,undefined);assert.equal(workers[0].onmessage,null);onlyTimer(timers);
  const second=api.prepare({file:bytes()});await tick();assert.equal(workers.length,1);
  workers[0].onmessage({data:{id:workers[0].message.id,ok:false,error:{code:'stale-source',message:'x'}}});
  await assert.rejects(second,{code:'stale-source'});assert.equal(workers[0].terminated,undefined);
  const third=api.inspectPage({file:bytes()});await tick();assert.equal(workers.length,1);reply(workers[0],{n:3});assert.equal((await third).n,3);
});

test('idle slot holds one worker: the second finished worker is terminated at once',async()=>{
  const {api,workers,timers}=load();
  const a=api.inspectPage({file:bytes()}),b=api.inspectPage({file:bytes()});await tick();assert.equal(workers.length,2);
  reply(workers[0]);await a;reply(workers[1]);await b;
  assert.equal(workers[0].terminated,undefined);assert.equal(workers[1].terminated,true);onlyTimer(timers);
  const c=api.inspectPage({file:bytes()});await tick();assert.equal(workers.length,2);assert.equal(workers[0].message.id>workers[1].message.id,true);reply(workers[0]);await c;
});

test('worker errors: idle onerror evicts it, in-flight onerror terminates and is never parked',async()=>{
  const {api,workers,timers}=load();
  const a=api.inspectPage({file:bytes()});await tick();reply(workers[0]);await a;
  workers[0].onerror();assert.equal(workers[0].terminated,true);assert.equal(timers.size,0);
  const b=api.inspectPage({file:bytes()});await tick();assert.equal(workers.length,2);
  workers[1].onerror();await assert.rejects(b,{code:'engine'});assert.equal(workers[1].terminated,true);assert.equal(timers.size,0);
  const c=api.inspectPage({file:bytes()});await tick();assert.equal(workers.length,3);reply(workers[2]);await c;
});

test('reusing the idle worker cancels its 60 s timer',async()=>{
  const {api,workers,timers}=load();
  const a=api.inspectPage({file:bytes()});await tick();reply(workers[0]);await a;
  const expire=onlyTimer(timers);
  const b=api.inspectPage({file:bytes()});await tick();assert.equal(workers.length,1);assert.equal(timers.size,0);
  expire();assert.equal(workers[0].terminated,undefined,'an expired callback cannot terminate the active worker');
  reply(workers[0],{ok:1});assert.equal((await b).ok,1);
});

test('60 s expiry and dispose() each terminate the idle worker; repeated dispose() is a no-op',async()=>{
  const {api,workers,timers}=load();
  api.dispose();assert.equal(workers.length,0);
  const a=api.inspectPage({file:bytes()});await tick();reply(workers[0]);await a;
  onlyTimer(timers)();assert.equal(workers[0].terminated,true);assert.equal(workers[0].onerror,null);
  const b=api.inspectPage({file:bytes()});await tick();assert.equal(workers.length,2);reply(workers[1]);await b;
  onlyTimer(timers);api.dispose();assert.equal(workers[1].terminated,true);assert.equal(timers.size,0);
  workers[1].terminated='once';api.dispose();assert.equal(workers[1].terminated,'once');
});
