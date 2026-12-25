import test from 'node:test';
import assert from 'node:assert/strict';
import {createPCMStore,phoneTime} from '../src/pcm-store.js';
const id='a'.repeat(24),month='2026-09';
function fixture(){
 const tables={publication:new Map([['current',{generation:'g1',chunks:['g1:0'],patient_count:1,billing_count:1}]]),sources:new Map([['g1:0',{generation:'g1',patients:[{id,patient:'Example, Morgan',current_candidate:true,collected:999999}],billing:[{id,month,billed:true,payment_received:true,collected:999999}]}]]),workflow:new Map(),members:new Map(),activities:new Map(),changes:new Map(),phones:new Map(),phone_changes:new Map(),calls:new Map(),call_changes:new Map(),call_meta:new Map(),call_chunks:new Map()};
 let mutex=Promise.resolve();
 const db={uid:()=> 'test-uid',timestamp:()=>new Date().toISOString(),get:async(b,id)=>tables[b].has(id)?{id,...structuredClone(tables[b].get(id))}:null,list:async(b,filter)=>[...tables[b]].map(([id,r])=>({id,...structuredClone(r)})).filter(r=>!filter||r[filter[0]]===filter[2]),transaction(fn){const task=mutex.then(async()=>{const writes=[];await fn({get:db.get,set:(b,id,d)=>writes.push([b,id,structuredClone(d)])});for(const [b,id,d] of writes)tables[b].set(id,d);});mutex=task.catch(()=>{});return task;}};
 return {tables,db,store:createPCMStore({db}),other:()=>createPCMStore({db})};
}
const save=(store,revision,values)=>store.api('/api/pcm/'+id+'/state',{method:'POST',body:JSON.stringify({revision,values,recorded_by:'forged'})});
test('shared staff view strips financial amounts',async()=>{const f=fixture();const r=await f.store.api('/api/pcm?month='+month);assert.equal(r.rows[0].payment_received,true);assert.ok(!JSON.stringify(r).includes('999999'));});
test('shared edits reject stale revisions and preserve an immutable change record',async()=>{const f=fixture();await save(f.store,0,{status:'enrolled'});const r=await f.other().api('/api/pcm/'+id+'?month='+month);assert.equal(r.state.status,'enrolled');assert.equal(r.state.recorded_by,'test-uid');assert.equal(f.tables.changes.size,1);assert.equal([...f.tables.changes.values()][0].previous.status,'candidate');await assert.rejects(save(f.other(),0,{status:'paused'}),/changed/);});
test('two simultaneous initial edits do not overwrite one another',async()=>{const f=fixture();const results=await Promise.allSettled([save(f.store,0,{status:'enrolled'}),save(f.other(),0,{status:'paused'})]);assert.equal(results.filter(x=>x.status==='fulfilled').length,1);assert.equal(f.tables.changes.size,1);});
test('retrying an activity counts minutes once; a reused request with different contents fails',async()=>{const f=fixture();const body={month,actor:'Example staff',minutes:12,note:'Synthetic check',request_id:'12345678-1234-1234-1234-123456789012'};const call=b=>f.store.api('/api/pcm/'+id+'/activity',{method:'POST',body:JSON.stringify(b)});await Promise.all([call(body),call(body)]);assert.equal((await f.other().api('/api/pcm/'+id+'?month='+month)).logged_minutes,12);await assert.rejects(call({...body,minutes:13}),/changed/);});
test('incomplete publications are never presented',async()=>{const f=fixture();f.tables.sources.clear();await assert.rejects(f.store.api('/api/pcm'),/incomplete/);});
test('activity-only patients remain after leaving the candidate list',async()=>{const f=fixture();await f.store.api('/api/pcm/'+id+'/activity',{method:'POST',body:JSON.stringify({month,actor:'Example staff',minutes:5,note:'Synthetic',request_id:'12345678-1234-1234-1234-123456789012'})});f.tables.publication.get('current').patient_count=0;f.tables.sources.get('g1:0').patients=[];const r=await f.other().api('/api/pcm');assert.equal(r.rows[0].id,id);assert.equal(r.rows[0].current_candidate,false);});

// ---- Phone time ----
const num='7135550100',post=(store,path,body)=>store.api(path,{method:'POST',body:JSON.stringify(body)});
const callDoc=(extra={})=>({patientId:id,patientMonth:id+':'+month,period:month,number:num,started:'2026-09-10T10:00:00-0500',direction:'Incoming',seconds:100,ext:'1000',bucket:'staff',active:true,excluded:false,excluded_reason:'',revision:0,...extra});
function withCalls(f,calls){calls.forEach((c,i)=>f.tables.calls.set(String(1000+i),c));}
async function enroll(f,when='2026-09-05T15:00:00.000Z'){await save(f.store,0,{status:'enrolled'});const c=f.tables.changes.get(id+'__enrollment__1');c.occurred=when;}
test('phone minutes are the floor of the summed seconds, split staff and physician',()=>{
 const calls=[callDoc({seconds:50}),callDoc({seconds:50}),callDoc({seconds:50}),callDoc({seconds:119,bucket:'physician',ext:'1701'})];
 const t=phoneTime(calls,{status:'enrolled'},'2026-09-01');assert.deepEqual([t.staff,t.physician,t.minutes],[2,1,3]);});
test('nothing counts unless the patient is enrolled, and the enrolment day must be known',()=>{
 assert.equal(phoneTime([callDoc({seconds:600})],{status:'outreach'},'2026-09-01').minutes,0);
 assert.equal(phoneTime([callDoc({seconds:600})],{status:'enrolled'},'').minutes,0);});
test('calls before the enrolment day, removed calls and calls on a re-linked number do not count',()=>{
 const t=phoneTime([callDoc({seconds:600,started:'2026-09-04T16:00:00-0500'}),callDoc({seconds:600,excluded:true}),callDoc({seconds:600,active:false}),callDoc({seconds:600,started:'2026-09-05T08:00:00-0500'})],{status:'enrolled'},'2026-09-05');
 assert.equal(t.minutes,10);assert.deepEqual(t.rows.map(r=>r.counted),[false,false,false,true]);});
test('patient view adds phone minutes to typed minutes and never changes the monthly status',async()=>{const f=fixture();await enroll(f);
 withCalls(f,[callDoc({seconds:400}),callDoc({seconds:260,bucket:'physician'}),callDoc({seconds:900,started:'2026-09-01T09:00:00-0500'})]);
 await post(f.store,'/api/pcm/'+id+'/activity',{month,actor:'Example staff',minutes:7,note:'Synthetic',request_id:'22345678-1234-1234-1234-123456789012'});
 const r=await f.store.api('/api/pcm/'+id+'?month='+month);
 assert.equal(r.enrolled_since,'2026-09-05');assert.deepEqual([r.phone_staff_minutes,r.phone_physician_minutes,r.typed_minutes,r.logged_minutes],[6,4,7,17]);
 assert.equal(r.monthly.status,'not_started');assert.equal(f.tables.workflow.has(id+'__'+month),false);});
test('removing a call needs a reason, keeps an audit record, and can be restored',async()=>{const f=fixture();await enroll(f);withCalls(f,[callDoc({seconds:600})]);
 await assert.rejects(post(f.store,'/api/pcm/calls/1000',{revision:0,excluded:true,reason:' '}),/why this call/);
 await post(f.store,'/api/pcm/calls/1000',{revision:0,excluded:true,reason:'Scheduling call'});
 let r=await f.store.api('/api/pcm/'+id+'?month='+month);assert.equal(r.phone_minutes,0);assert.equal(r.calls[0].excluded_reason,'Scheduling call');
 assert.deepEqual({...f.tables.call_changes.get('1000__1'),occurred:0},{callId:'1000',patientId:id,excluded:true,reason:'Scheduling call',revision:1,recorded_by:'test-uid',occurred:0});
 assert.equal(f.tables.calls.get('1000').seconds,600);assert.ok(!('id' in f.tables.calls.get('1000')));
 await assert.rejects(post(f.other(),'/api/pcm/calls/1000',{revision:0,excluded:false}),/changed/);
 await post(f.store,'/api/pcm/calls/1000',{revision:1,excluded:false});
 r=await f.store.api('/api/pcm/'+id+'?month='+month);assert.equal(r.phone_minutes,10);assert.equal(f.tables.call_changes.size,2);});
test('linking a number records who and what changed; stale and invalid links are refused',async()=>{const f=fixture();
 await assert.rejects(post(f.store,'/api/pcm/phones/555',{revision:0,status:'linked',patientId:id,source:'manual'}),/10-digit/);
 await assert.rejects(post(f.store,'/api/pcm/phones/'+num,{revision:0,status:'linked',patientId:'b'.repeat(24),source:'manual'}),/Patient not found/);
 await post(f.store,'/api/pcm/phones/'+num,{revision:0,status:'linked',patientId:id,source:'confirmed'});
 assert.deepEqual(f.tables.phone_changes.get(num+'__1').previous,{status:'unlinked',patientId:'',source:'manual'});
 assert.equal(f.tables.phones.get(num).recorded_by,'test-uid');assert.ok(f.tables.members.has(id));
 await assert.rejects(post(f.other(),'/api/pcm/phones/'+num,{revision:0,status:'not_patient',source:'manual'}),/changed/);
 await post(f.store,'/api/pcm/phones/'+num,{revision:1,status:'unlinked',source:'manual'});
 assert.deepEqual(f.tables.phone_changes.get(num+'__2').previous,{status:'linked',patientId:id,source:'confirmed'});
 assert.equal(f.tables.phones.get(num).patientId,'');
 const r=await f.store.api('/api/pcm/'+id+'?month='+month);assert.deepEqual(r.phones,[]);});
test('link queue lists undecided numbers, suggestions first, and drops decided ones',async()=>{const f=fixture();
 f.tables.call_meta.set('current',{run:'r1',chunks:['r1:0'],queue_count:3,summary_count:1,calls_through:'2026-09-20',built:'2026-09-21T05:30:00'});
 f.tables.call_chunks.set('r1:0',{run:'r1',queue:[{number:'7135550101',name:'WIRELESS CALLER',calls:9,seconds:900,last:'2026-09-19',suggested:'',basis:''},{number:num,name:'EXAMPLE MORGAN',calls:2,seconds:120,last:'2026-09-18',suggested:id,basis:'last_first'},{number:'7135550102',name:'SOMEONE ELSE',calls:1,seconds:30,last:'2026-09-17',suggested:'f'.repeat(24),basis:'last_first'}],summary:[{id,minutes:42,confirmed:false}]});
 let q=await f.store.api('/api/pcm/phones/queue');assert.deepEqual(q.rows.map(r=>r.number),[num,'7135550101','7135550102']);
 assert.equal(q.rows[0].suggested_patient,'Example, Morgan');assert.equal(q.rows[2].suggested,'');assert.equal(q.calls_through,'2026-09-20');
 assert.equal((await f.store.api('/api/pcm/phones/queue?q=morgan')).total,1);assert.equal((await f.store.api('/api/pcm/phones/queue?q=(713) 555-0102')).total,1);
 await post(f.store,'/api/pcm/phones/'+num,{revision:0,status:'linked',patientId:id,source:'confirmed'});
 await post(f.store,'/api/pcm/phones/7135550101',{revision:0,status:'not_patient',source:'manual'});
 q=await f.store.api('/api/pcm/phones/queue');assert.deepEqual(q.rows.map(r=>r.number),['7135550102']);assert.equal(q.decided,2);
 const list=await f.store.api('/api/pcm?month='+month+'&sort=phone');assert.equal(list.rows[0].phone_minutes_3mo,42);assert.equal(list.rows[0].phone_confirmed,false);
 assert.equal((await f.store.api('/api/pcm/meta')).calls_through,'2026-09-20');});
test('incomplete call data is never presented',async()=>{const f=fixture();
 f.tables.call_meta.set('current',{run:'r2',chunks:['r2:0'],queue_count:1,summary_count:0});
 await assert.rejects(f.store.api('/api/pcm/phones/queue'),/incomplete/);
 f.tables.call_chunks.set('r2:0',{run:'r2',queue:[],summary:[]});await assert.rejects(f.store.api('/api/pcm/phones/queue'),/validation failed/);});
