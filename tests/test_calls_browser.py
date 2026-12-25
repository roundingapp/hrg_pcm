"""Drive the real PCM interface and store in real browser engines for phone time, on synthetic data."""
import functools,threading,unittest
from pathlib import Path
from http.server import SimpleHTTPRequestHandler,ThreadingHTTPServer
from playwright.sync_api import sync_playwright,expect
ROOT=Path(__file__).resolve().parents[1]
HTML='''<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/shared/owner.css"><link rel="stylesheet" href="/shared/pcm.css">
<main id="content"></main><dialog id="detail"><h2 id="dialog-title"></h2><div id="dialog-content"></div></dialog><div id="toast" hidden></div><script type="module">
import {createPCM} from '/shared/pcm.js';
import {createPCMStore} from '/src/pcm-store.js';
const id='a'.repeat(24),other='b'.repeat(24),month=new Date().toLocaleDateString('en-CA',{timeZone:'America/Chicago'}).slice(0,7);
const names=['publication','sources','workflow','members','activities','changes','phones','phone_changes','calls','call_changes','call_meta','call_chunks'];
const tables=Object.fromEntries(names.map(n=>[n,new Map()]));window.tables=tables;window.month=month;window.id=id;
tables.publication.set('current',{generation:'g1',chunks:['g1:0'],patient_count:2,billing_count:0,asof:month+'-01',built:month+'-01T05:00:00'});
tables.sources.set('g1:0',{generation:'g1',patients:[{id,patient:'Example, Morgan',cohorts:'Synthetic',current_candidate:true},{id:other,patient:'Sample, Riley',cohorts:'Synthetic',current_candidate:true}],billing:[]});
tables.call_meta.set('current',{run:'r1',chunks:['r1:0'],queue_count:2,summary_count:1,calls_through:month+'-02',built:month+'-03T05:30:00'});
tables.call_chunks.set('r1:0',{run:'r1',queue:[{number:'7135550100',name:'EXAMPLE MORGAN',calls:3,seconds:1500,last:month+'-02',suggested:id,basis:'last_first'},{number:'7135550101',name:'WIRELESS CALLER',calls:4,seconds:300,last:month+'-02',suggested:'',basis:''}],summary:[{id,minutes:42,confirmed:false}]});
const call=(n,extra)=>tables.calls.set(String(n),{patientId:id,patientMonth:id+':'+month,period:month,number:'7135550100',started:month+'-02T10:15:00-06:00',direction:'Incoming',seconds:600,ext:'1000',bucket:'staff',active:true,excluded:false,excluded_reason:'',revision:0,...extra});
call(1,{});call(2,{seconds:330,bucket:'physician',ext:'1701',direction:'Outgoing',started:month+'-02T14:00:00-06:00'});
const copy=v=>structuredClone(v);let mutex=Promise.resolve();
const db={uid:()=>'test-uid',timestamp:()=>window.clock||new Date().toISOString(),get:async(b,k)=>tables[b].has(k)?{id:k,...copy(tables[b].get(k))}:null,
 list:async(b,f)=>[...tables[b]].map(([k,r])=>({id:k,...copy(r)})).filter(r=>!f||r[f[0]]===f[2]),
 transaction(fn){const task=mutex.then(async()=>{const writes=[];await fn({get:db.get,set:(b,k,d)=>writes.push([b,k,copy(d)])});for(const [b,k,d] of writes)tables[b].set(k,d);});mutex=task.catch(()=>{});return task;}};
const store=createPCMStore({db});let version=0;const $=s=>document.querySelector(s);
const openDialog=(title,html)=>{version++;$('#dialog-title').textContent=title;$('#dialog-content').innerHTML=html;if(!$('#detail').open)$('#detail').showModal();};
window.pcm=createPCM({api:(p,o)=>store.api(p,o),openDialog,dialogVersion:()=>version,toast:m=>{$('#toast').textContent=m;},showFinancials:false,phoneTime:true});
$('#content').innerHTML=pcm.render();await pcm.wire();window.ready=true;
</script>'''
class Handler(SimpleHTTPRequestHandler):
 def log_message(self,*args):pass
 def do_GET(self):
  if self.path=='/calls-check':
   raw=HTML.encode();self.send_response(200);self.send_header('Content-Type','text/html');self.send_header('Content-Length',str(len(raw)));self.end_headers();self.wfile.write(raw)
  else:super().do_GET()
class CallsBrowser(unittest.TestCase):
 @classmethod
 def setUpClass(cls):
  cls.server=ThreadingHTTPServer(('127.0.0.1',0),functools.partial(Handler,directory=str(ROOT)));threading.Thread(target=cls.server.serve_forever,daemon=True).start();cls.pw=sync_playwright().start()
 @classmethod
 def tearDownClass(cls):cls.pw.stop();cls.server.shutdown();cls.server.server_close()
 def each_browser(self,check):
  for name in ['chromium','webkit']:
   with self.subTest(browser=name):
    browser=getattr(self.pw,name).launch(**({'channel':'chrome','headless':True} if name=='chromium' else {'headless':True}));page=browser.new_page(viewport={'width':1280,'height':900})
    errors=[];page.on('pageerror',lambda e:errors.append(str(e)))
    try:page.goto('http://127.0.0.1:%s/calls-check'%self.server.server_port);page.wait_for_function('window.ready');check(page);self.assertEqual(errors,[])
    finally:browser.close()
 def test_confirm_a_suggestion_then_count_remove_and_restore_calls(self):
  def check(page):
   row=page.locator('#pcm-table tr',has_text='Example, Morgan')
   expect(row).to_contain_text('42');expect(row).to_contain_text('Unconfirmed')
   page.get_by_role('button',name='Phone links').click()
   queue=page.locator('#dialog-content')
   expect(queue).to_contain_text('(713) 555-0100');expect(queue).to_contain_text('2 unlinked numbers')
   queue.locator('tr',has_text='(713) 555-0100').get_by_role('button',name='Confirm').click()
   expect(queue).to_contain_text('1 unlinked numbers');expect(queue).not_to_contain_text('EXAMPLE MORGAN')
   self.assertEqual(page.evaluate("tables.phones.get('7135550100').source"),'confirmed')
   self.assertEqual(page.evaluate("tables.phone_changes.get('7135550100__1').current.patientId"),'a'*24)
   queue.locator('tr',has_text='(713) 555-0101').get_by_role('button',name='Not a patient').click()
   expect(queue).to_contain_text('No numbers to review')
   # Not enrolled: calls are listed but nothing counts.
   page.evaluate("document.querySelector('#detail').close()");row.get_by_role('button',name='Example, Morgan').click()
   card=page.locator('#calls-card');expect(card).to_contain_text('Calls count only while the patient is enrolled')
   expect(card.locator('.card-head b')).to_have_text('0 min');expect(card).to_contain_text('Not enrolled');expect(card).to_contain_text('(713) 555-0100')
   # Enrol on the 1st (clock pinned), reopen: 600s staff + 330s physician = 10 + 5 minutes.
   page.evaluate("window.clock=month+'-01T15:00:00.000Z'")
   page.locator('#patient-form select[name=status]').select_option('enrolled');page.locator('#patient-form button').click()
   expect(card.locator('.card-head b')).to_have_text('15 min');expect(card).to_contain_text('Staff 10 min · physician 5 min')
   expect(card.locator('tbody tr').first).to_contain_text('Office called');expect(card.locator('tbody tr').first).to_contain_text('2:00 PM')
   # Remove the staff call with a reason; restore it.
   staff=card.locator('tbody tr',has_text='Patient called');staff.locator('input[name=reason]').fill('Scheduling only');staff.get_by_role('button',name='Remove').click()
   expect(card.locator('.card-head b')).to_have_text('5 min');expect(card).to_contain_text('Removed: Scheduling only')
   self.assertEqual(page.evaluate("tables.call_changes.get('1__1').reason"),'Scheduling only')
   card.get_by_role('button',name='Restore').click();expect(card.locator('.card-head b')).to_have_text('15 min')
   self.assertEqual(page.evaluate("tables.workflow.has(id+'__'+month)"),False)
   # Unlink: the link history keeps the prior value.
   card.get_by_role('button',name='Unlink').click();expect(card).to_contain_text('No phone number is linked')
   self.assertEqual(page.evaluate("tables.phone_changes.get('7135550100__2').previous.status"),'linked')
  self.each_browser(check)
 def test_manual_link_by_number_and_patient_search(self):
  def check(page):
   page.get_by_role('button',name='Phone links').click()
   page.locator('#link-number').fill('555');page.locator('#link-search').fill('sample');page.get_by_role('button',name='Find patient').click()
   expect(page.locator('#link-error')).to_have_text('Enter a 10-digit phone number.')
   page.locator('#link-number').fill('1 (832) 555-0199');page.get_by_role('button',name='Find patient').click()
   page.get_by_role('button',name='Link (832) 555-0199').click()
   page.wait_for_function("tables.phones.has('8325550199')")
   self.assertEqual(page.evaluate("[tables.phones.get('8325550199').patientId,tables.phones.get('8325550199').source]"),['b'*24,'manual'])
   # "Choose patient" on a queue row carries the number into the form.
   page.locator('#dialog-content tr',has_text='(713) 555-0101').get_by_role('button',name='Choose patient').click()
   expect(page.locator('#link-number')).to_have_value('(713) 555-0101')
  self.each_browser(check)
if __name__=='__main__':unittest.main()
