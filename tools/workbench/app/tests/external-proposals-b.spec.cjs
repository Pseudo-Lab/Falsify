const {test}=require('node:test');const assert=require('node:assert/strict');const {create}=require('../dist/external-proposals.js');
const hash='a'.repeat(64),segments=[{id:'s',pageIndex:0,text:'value 10 [1] value 10 [1]'}];
const batch=(id,items)=>({schema:'falsify.external-batch.v1',id,role:'red',fileHash:hash,raw:'original '+id,items});
const item=(id,after,start=0)=>({id,kind:'change',before:'value 10',after,segmentId:'s',pageIndex:0,anchor:{start,end:start+8},matchStatus:'matched'});
test('additive duplicates, conflicts, combine, bind and restore',()=>{const c=create({fileHash:hash,segments});c.append(batch('a',[item('x','value 20'),item('y','')]));c.append(batch('b',[item('z','value 20'),{id:'m',kind:'change',before:'value 10',after:'value 30',matchStatus:'ambiguous'}]));let s=c.snapshot();assert.equal(s.batches.length,2);assert.equal(s.items.length,3);assert.equal(s.items[0].sourceRefs.length,2);c.setEnabled('p1',true);c.setEnabled('p2',true);assert.deepEqual(c.edits().map(x=>x.after),['']);c.bind('p3',{segmentId:'s',pageIndex:0,anchor:{start:13,end:21}});c.setEnabled('p3',true);assert.equal(c.edits().length,2);const id=c.combine(['p1','p2'],{before:'value 10',after:'value 40',segmentId:'s',pageIndex:0,anchor:{start:0,end:8}});c.setEnabled(id,true);assert.deepEqual(c.edits().map(x=>x.after),['value 30','value 40']);s=c.snapshot();const d=create({fileHash:hash,segments});d.restore(s);assert.deepEqual(d.snapshot(),s);s.items[0].anchor.end=7;assert.throws(()=>d.restore(s));assert.throws(()=>d.bind('p3',{segmentId:'s',pageIndex:0,anchor:{start:0,end:7}}));});

test('distinct unlocated BLUE findings remain separate and out-of-range anchors are rejected',()=>{const c=create({fileHash:hash,role:'blue',segments});c.append({schema:'falsify.external-batch.v1',id:'blue',role:'blue',fileHash:hash,raw:'findings',items:[{id:'x',kind:'finding',rationale:'first',matchStatus:'missing'},{id:'y',kind:'finding',rationale:'second',matchStatus:'missing'}]});assert.equal(c.snapshot().items.length,2);const d=create({fileHash:hash,segments});d.append(batch('a',[item('x','changed')]));assert.throws(()=>d.bind('p1',{segmentId:'s',pageIndex:0,before:'value 10 [1]',anchor:{start:13,end:99}}));});

test('BLUE binding updates quote and restore validates the exact range',()=>{const c=create({fileHash:hash,role:'blue',segments});c.append({schema:'falsify.external-batch.v1',id:'b',role:'blue',fileHash:hash,raw:'answer',items:[{id:'x',kind:'finding',quote:'wrong',matchStatus:'missing'}]});c.bind('p1',{segmentId:'s',pageIndex:0,before:'value 10',anchor:{start:13,end:21}});assert.equal(c.snapshot().items[0].quote,'wrong');assert.equal(c.snapshot().items[0].sourceQuote,'value 10');const snap=c.snapshot();snap.items[0].sourceQuote='wrong';assert.throws(()=>c.restore(snap));});

test('atomic selection keeps provenance and rejects invalid changes without mutation',()=>{
  const c=create({fileHash:hash,segments});c.append(batch('a',[item('x','value 20'),item('y','value 30')]));c.setEnabled('p1',true);
  const before=c.snapshot();assert.throws(()=>c.setSelection([{id:'p2',enabled:true}]));assert.deepEqual(c.snapshot(),before);
  c.setSelection([{id:'p1',enabled:false},{id:'p2',enabled:true}]);assert.deepEqual(c.edits().map(x=>x.after),['value 30']);
  assert.deepEqual(c.snapshot().items[0].sourceRefs,before.items[0].sourceRefs);assert.equal(c.snapshot().batches[0].raw,'original a');
});

test('structured table-cell and chart-point proposals track conflicts and getters separately from edits()',()=>{
  const c=create({fileHash:hash,segments});
  c.append(batch('s',[
    item('p', 'value 20'),
    {id:'t1',kind:'table-cell',before:'81%',after:'91%',pageIndex:0,anchor:null,matchStatus:'matched',tableTarget:{tableId:'t',pageIndex:0,row:1,column:1,bbox:null,before:'81%',after:'91%'}},
    {id:'t2',kind:'table-cell',before:'81%',after:'92%',pageIndex:0,anchor:null,matchStatus:'matched',tableTarget:{tableId:'t',pageIndex:0,row:1,column:1,bbox:null,before:'81%',after:'92%'}},
    {id:'v1',kind:'chart-point',before:'0.5',after:'0.2',pageIndex:0,anchor:null,matchStatus:'matched',visualTarget:{figureId:'f',pageIndex:0,bbox:null,series:'loss',pointIndex:0,markIndex:null,beforeValue:0.5,afterValue:0.2}}
  ]));
  c.setEnabled('p1',true);c.setEnabled('p2',true);c.setEnabled('p4',true);
  assert.equal(c.edits().length,1);assert.equal(c.tableEdits().length,1);assert.equal(c.visualEdits().length,1);
  c.setEnabled('p3',true);
  assert.equal(c.snapshot().items[1].enabled,false);assert.equal(c.tableEdits()[0].after,'92%');
});
