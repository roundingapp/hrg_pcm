const statuses=['candidate','review','outreach','enrolled','paused','declined'];
const monthlyStatuses=['not_started','in_progress','complete','ready_to_bill','submitted'];
const day=()=>new Date().toLocaleDateString('en-CA',{timeZone:'America/Chicago'});
const conflict=()=>Object.assign(Error('This record changed. Reload it before saving.'),{status:409});
const patientFields=['id','patient','cohorts','tier','stage','plan','last_visit','provider','first_dx','last_dx','dx_encounters','current_candidate'];
const validateMonth=m=>{if(!/^\d{4}-(0[1-9]|1[0-2])$/.test(m))throw Error('Choose a valid activity month.');return m;};
const iso=t=>t?.toDate?t.toDate().toISOString():t||'';
const tenDigits=n=>/^\d{10}$/.test(n||'');
const callDay=c=>String(c.started||'').slice(0,10);
const localDay=t=>t?new Date(t).toLocaleDateString('en-CA',{timeZone:'America/Chicago'}):'';
// Phone minutes for one patient-month. A call counts only when the patient is enrolled, the number is
// still linked to them, staff have not removed it, and it happened on or after the enrolment day.
// Minutes are the floor of the summed seconds per bucket; single calls are never rounded up.
export function phoneTime(calls,state,enrolledSince){
  const counts=c=>state.status==='enrolled'&&!!enrolledSince&&c.active&&!c.excluded&&callDay(c)>=enrolledSince;
  const seconds={staff:0,physician:0};
  const rows=calls.map(c=>{const counted=counts(c);if(counted)seconds[c.bucket]+=c.seconds;return {...c,counted};});
  const staff=Math.floor(seconds.staff/60),physician=Math.floor(seconds.physician/60);
  return {rows,staff,physician,minutes:staff+physician};
}
export function createPCMStore({db}) {
  let published=null,source=null,callMeta=null,callSource=null;
  // Call reference data (link queue + look-back summary) is optional: before the first call publish it is simply empty.
  async function callData(){
    const next=await db.get('call_meta','current');
    if(!next)return {meta:null,queue:[],summary:new Map()};
    if(!callSource||next.run!==callMeta?.run){
      const chunks=await Promise.all(next.chunks.map(id=>db.get('call_chunks',id)));
      if(chunks.some(x=>!x||x.run!==next.run))throw Error('Call data is incomplete. Try Refresh shortly.');
      const queue=chunks.flatMap(x=>x.queue||[]),summary=chunks.flatMap(x=>x.summary||[]);
      if(queue.length!==next.queue_count||summary.length!==next.summary_count)throw Error('Call data validation failed. Try Refresh shortly.');
      callSource={queue,summary:new Map(summary.map(r=>[r.id,r]))};
    }
    callMeta=next;return {meta:next,...callSource};
  }
  async function knownPatient(identity){
    if(!/^[a-f0-9]{24}$/.test(identity||''))throw Error('Patient not found.');
    const data=await sources(),member=await db.get('members',identity);
    const patient=data.patients.find(p=>p.id===identity)||member?.patient;
    if(!patient)throw Error('Patient not found.');return patient;
  }
  const signedIn=()=>{const uid=db.uid();if(!uid)throw Error('Sign in to open PCM.');return uid;};
  const linkOf=r=>r?{status:r.status,patientId:r.patientId,source:r.source}:{status:'unlinked',patientId:'',source:'manual'};
  // Link a number to a patient, mark it as not a patient, or unlink it. Every change keeps a before/after record.
  async function savePhone(number,body){
    if(!tenDigits(number))throw Error('Enter a 10-digit phone number.');
    if(!['linked','not_patient','unlinked'].includes(body.status)||!['confirmed','manual'].includes(body.source))throw Error('Invalid phone link.');
    const uid=signedIn(),patientId=body.status==='linked'?body.patientId:'';
    const patient=body.status==='linked'?await knownPatient(patientId):null;
    await db.transaction(async t=>{
      const existing=await t.get('phones',number),saved=patient&&await t.get('members',patientId);
      if(body.revision!==(existing?.revision||0))throw conflict();
      const current={status:body.status,patientId,source:body.source},revision=(existing?.revision||0)+1;
      if(patient&&!saved)t.set('members',patientId,{patient,recorded_by:uid,updated:db.timestamp()});
      t.set('phone_changes',number+'__'+revision,{number,previous:linkOf(existing),current,revision,recorded_by:uid,occurred:db.timestamp()});
      t.set('phones',number,{...current,revision,recorded_by:uid,updated:db.timestamp()});
    });return {saved:true};
  }
  // Remove a call from the count (reason required) or restore it. Call facts are never edited here.
  async function saveCall(callId,body){
    if(!/^\d{1,24}$/.test(callId)||typeof body.excluded!=='boolean')throw Error('Invalid call request.');
    const reason=body.excluded?String(body.reason||'').trim():'';
    if(body.excluded&&(!reason||reason.length>500))throw Error('Enter why this call is not care management (at most 500 characters).');
    const uid=signedIn();
    await db.transaction(async t=>{
      const existing=await t.get('calls',callId);
      if(!existing)throw Error('Call not found.');
      if(body.revision!==existing.revision||existing.excluded===body.excluded)throw conflict();
      const {id:_,...facts}=existing,revision=existing.revision+1;
      t.set('call_changes',callId+'__'+revision,{callId,patientId:existing.patientId,excluded:body.excluded,reason,revision,recorded_by:uid,occurred:db.timestamp()});
      t.set('calls',callId,{...facts,excluded:body.excluded,excluded_reason:reason,revision,recorded_by:uid,updated:db.timestamp()});
    });return {saved:true};
  }
  // Unlinked numbers awaiting a staff decision, suggestions first.
  async function queue(url){
    const [data,calls,phones,members]=await Promise.all([sources(),callData(),db.list('phones'),db.list('members')]);
    const decided=new Map(phones.map(r=>[r.id,r]));
    const names=new Map([...members.map(r=>[r.id,r.patient.patient]),...data.patients.map(p=>[p.id,p.patient])]);
    const q=(url.searchParams.get('q')||'').toLocaleLowerCase().trim(),digits=q.replace(/\D/g,'');
    const rows=calls.queue.filter(r=>(decided.get(r.number)?.status||'unlinked')==='unlinked')
      .map(r=>({...r,revision:decided.get(r.number)?.revision||0,suggested_patient:names.get(r.suggested)||'',suggested:names.has(r.suggested)?r.suggested:''}))
      .filter(r=>!q||(digits&&r.number.includes(digits))||[r.name,r.suggested_patient].join(' ').toLocaleLowerCase().includes(q));
    rows.sort((a,b)=>Number(!!b.suggested)-Number(!!a.suggested)||b.seconds-a.seconds||a.number.localeCompare(b.number));
    const page=Math.max(0,Number(url.searchParams.get('page')||0)||0);
    return {rows:rows.slice(page*25,(page+1)*25),total:rows.length,suggested:rows.filter(r=>r.suggested).length,page,
      calls_through:calls.meta?.calls_through||'',built:calls.meta?.built||'',
      decided:phones.filter(r=>r.status!=='unlinked').length};
  }
  async function sources(){
    const next=await db.get('publication','current');
    if(!next)throw Error('The first PCM dataset is being prepared. Use Refresh to check again.');
    if(!source||next.generation!==published?.generation){
      const chunks=await Promise.all(next.chunks.map(id=>db.get('sources',id)));
      if(chunks.some(x=>!x||x.generation!==next.generation))throw Error('The PCM publication is incomplete. Try Refresh shortly.');
      const patients=chunks.flatMap(x=>x.patients),billing=chunks.flatMap(x=>x.billing);
      if(patients.length!==next.patient_count||billing.length!==next.billing_count)throw Error('PCM publication validation failed. Try Refresh shortly.');
      source={patients:patients.map(p=>Object.fromEntries(patientFields.filter(k=>k in p).map(k=>[k,p[k]]))),billing:billing.map(r=>({id:r.id,month:r.month,billed:!!r.billed,payment_received:!!r.payment_received}))};
    }
    published=next;return source;
  }
  const decode=(item,period)=>item?{...item.values,revision:item.revision,updated:iso(item.updated),recorded_by:item.recorded_by}:{status:period==='enrollment'?'candidate':'not_started',revision:0};
  async function records(month) {
    const [data,enrollment,monthly,members,calls]=await Promise.all([sources(),db.list('workflow',['period','==','enrollment']),db.list('workflow',['period','==',month]),db.list('members'),callData()]);
    const states=new Map(enrollment.map(r=>[r.patientId,decode(r,'enrollment')]));
    const months=new Map(monthly.map(r=>[r.patientId,decode(r,month)]));
    const bills=new Map(data.billing.filter(r=>r.month===month).map(r=>[r.id,r]));
    const ever=new Set(data.billing.filter(r=>r.billed).map(r=>r.id));
    const saved=new Map(members.map(r=>[r.id,{...r.patient,current_candidate:false}]));
    const patients=new Map(saved);for(const p of data.patients)patients.set(p.id,p);
    return [...patients.values()].filter(p=>p.current_candidate!==false||saved.has(p.id)||states.has(p.id)||months.has(p.id)).map(p=>{
      const state=states.get(p.id)||decode(null,'enrollment');const bill=bills.get(p.id)||{};
      const phone=calls.summary.get(p.id);
      return {...p,state,monthly:months.get(p.id)||decode(null,month),billed:!!bill.billed,payment_received:!!bill.payment_received,
        phone_minutes_3mo:phone?phone.minutes:0,phone_confirmed:!!phone?.confirmed,
        previously_billed:ever.has(p.id),follow_up_due:!!(state.follow_up&&state.follow_up<=day())};
    });
  }
  async function save(identity,action,body){
    const period=action==='state'?'enrollment':validateMonth(body.month);
    if(!/^[a-f0-9]{24}$/.test(identity))throw Error('Patient not found.');
    const data=await sources(),member=await db.get('members',identity);
    const patient=data.patients.find(p=>p.id===identity)||member?.patient;
    if(!patient)throw Error('Patient not found.');
    const uid=db.uid();if(!uid)throw Error('Sign in to open PCM.');
    if(action==='activity'){
      if(!body.actor?.trim()||body.actor.length>120||!Number.isInteger(body.minutes)||body.minutes<0||body.minutes>1440||!body.note?.trim()||body.note.length>4000)throw Error('Enter who performed the activity, whole minutes (0–1440), and an activity note.');
      if(!/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(body.request_id||''))throw Error('Reload this form before recording activity.');
      await db.transaction(async t=>{
        const existing=await t.get('activities',body.request_id),saved=await t.get('members',identity);
        if(existing){if(existing.patientId!==identity||existing.period!==period||existing.actor!==body.actor.trim()||existing.minutes!==body.minutes||existing.note!==body.note.trim()||existing.recorded_by!==uid)throw conflict();return;}
        if(!saved)t.set('members',identity,{patient,recorded_by:uid,updated:db.timestamp()});
        t.set('activities',body.request_id,{patientId:identity,patientMonth:identity+':'+period,period,actor:body.actor.trim(),minutes:body.minutes,note:body.note.trim(),recorded_by:uid,occurred:db.timestamp()});
      });return {saved:true};
    }
    const allowed=['status','assigned_to','next_action','notes',...(period==='enrollment'?['billing_practitioner','follow_up']:[])];
    if(!body.values||Array.isArray(body.values)||typeof body.values!=='object'||Object.entries(body.values).some(([k,v])=>!allowed.includes(k)||typeof v!=='string'||v.length>4000))throw Error('Invalid workflow fields.');
    if(body.values.status&&!(period==='enrollment'?statuses:monthlyStatuses).includes(body.values.status))throw Error('Unknown workflow status.');
    if(body.values.follow_up&&!/^\d{4}-\d{2}-\d{2}$/.test(body.values.follow_up))throw Error('Choose a valid follow-up date.');
    const title=identity+'__'+period;
    await db.transaction(async t=>{
      const existing=await t.get('workflow',title),saved=await t.get('members',identity),old=decode(existing,period);
      if(body.revision!==old.revision)throw conflict();
      const previous=existing?.values||{status:period==='enrollment'?'candidate':'not_started'},values={...previous,...body.values};
      const revision=old.revision+1;
      if(!saved)t.set('members',identity,{patient,recorded_by:uid,updated:db.timestamp()});
      t.set('changes',title+'__'+revision,{patientId:identity,period,previous,current:values,revision,recorded_by:uid,occurred:db.timestamp()});
      t.set('workflow',title,{patientId:identity,period,values,revision,recorded_by:uid,updated:db.timestamp()});
    });return {saved:true};
  }
  async function api(path,options={}) {
    const url=new URL(path,'https://pcm.invalid');
    if(options.method==='POST') {
      const body=JSON.parse(options.body),phone=url.pathname.match(/^\/api\/pcm\/phones\/([^/]+)$/),call=url.pathname.match(/^\/api\/pcm\/calls\/([^/]+)$/);
      if(phone)return savePhone(phone[1],body);
      if(call)return saveCall(call[1],body);
      const m=url.pathname.match(/^\/api\/pcm\/([a-f0-9]{24})\/(state|monthly|activity)$/);
      if(!m)throw Error('Invalid PCM request.');return save(m[1],m[2],body);
    }
    if(url.pathname==='/api/pcm/meta'){await sources();const calls=await callData();return {...published,calls_through:calls.meta?.calls_through||''};}
    if(url.pathname==='/api/pcm/phones/queue')return queue(url);
    const month=validateMonth(url.searchParams.get('month')||day().slice(0,7));
    const rows=await records(month);
    if(url.pathname!=='/api/pcm') {
      const identity=url.pathname.split('/').pop(),record=rows.find(r=>r.id===identity);
      if(!record)throw Error('Patient not found.');
      const activities=(await db.list('activities',['patientMonth','==',identity+':'+month])).map(r=>({...r,occurred:iso(r.occurred)})).sort((a,b)=>b.occurred.localeCompare(a.occurred));
      const [calls,phones,changes]=await Promise.all([db.list('calls',['patientMonth','==',identity+':'+month]),db.list('phones',['patientId','==',identity]),db.list('changes',['patientId','==',identity])]);
      // Enrolment day = the latest recorded change into "enrolled". Unknown day ⇒ nothing counts.
      const entered=changes.filter(c=>c.period==='enrollment'&&c.current?.status==='enrolled'&&c.previous?.status!=='enrolled').sort((a,b)=>b.revision-a.revision)[0];
      const enrolledSince=record.state.status==='enrolled'&&entered?localDay(iso(entered.occurred)):'';
      const time=phoneTime(calls.sort((a,b)=>String(b.started).localeCompare(String(a.started))),record.state,enrolledSince);
      const typed=activities.reduce((s,a)=>s+a.minutes,0);
      return {...record,activities,typed_minutes:typed,logged_minutes:typed+time.minutes,enrolled_since:enrolledSince,
        calls:time.rows,phone_minutes:time.minutes,phone_staff_minutes:time.staff,phone_physician_minutes:time.physician,
        phones:phones.filter(r=>r.status==='linked').map(r=>({number:r.id,source:r.source,revision:r.revision}))};
    }
    const counts=Object.fromEntries(statuses.map(s=>[s,rows.filter(r=>r.state.status===s).length]));
    const status=url.searchParams.get('status')||'all',q=(url.searchParams.get('q')||'').toLocaleLowerCase();
    const matches=rows.filter(r=>(status==='all'||r.state.status===status)&&(!q||[r.patient,r.cohorts,r.plan,r.provider,r.state.assigned_to].join(' ').toLocaleLowerCase().includes(q)));
    if(url.searchParams.get('sort')==='phone')matches.sort((a,b)=>b.phone_minutes_3mo-a.phone_minutes_3mo||a.patient.localeCompare(b.patient));
    else matches.sort((a,b)=>Number(b.follow_up_due)-Number(a.follow_up_due)||(a.state.follow_up||'9999').localeCompare(b.state.follow_up||'9999')||Number(b.tier==='A')-Number(a.tier==='A')||(b.last_visit||'').localeCompare(a.last_visit||'')||a.patient.localeCompare(b.patient));
    const page=Math.max(0,Number(url.searchParams.get('page')||0)||0);
    return {rows:matches.slice(page*25,(page+1)*25),total:matches.length,counts,enrolled:counts.enrolled,billed:rows.filter(r=>r.billed).length,payment_received:rows.filter(r=>r.payment_received).length,month,page};
  }
  return {api,clear(){published=null;source=null;callMeta=null;callSource=null;}};
}
