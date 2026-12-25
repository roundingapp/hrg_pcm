// Security-rule tests for the phone-time collections, run against the Firestore emulator.
// Run: cd tests/rules && npm install && PATH=/opt/homebrew/opt/openjdk/bin:$PATH npm test
import test, {before, after, beforeEach} from 'node:test';
import {readFileSync} from 'node:fs';
import {initializeTestEnvironment, assertFails, assertSucceeds} from '@firebase/rules-unit-testing';
import {doc, getDoc, setDoc, updateDoc, deleteDoc, writeBatch, serverTimestamp} from 'firebase/firestore';

// RULES_FILE=<complete ruleset> tests the exact file that will be deployed; otherwise the repo fragment is wrapped.
const fragment = readFileSync(new URL('../../firestore/pcm.rules', import.meta.url), 'utf8');
const rules = process.env.RULES_FILE ? readFileSync(process.env.RULES_FILE, 'utf8')
  : "rules_version = '2';\nservice cloud.firestore {\n  match /databases/{database}/documents {\n" + fragment + '\n  }\n}\n';
const pid = 'a'.repeat(24), other = 'b'.repeat(24), ghost = 'c'.repeat(24), num = '7135550100', call = '1798000000001';
let env;
const as = uid => (uid ? env.authenticatedContext(uid) : env.unauthenticatedContext()).firestore();
const ts = serverTimestamp;
const link = (uid, revision, current, previous, extra = {}) => ({
  phone: {...current, revision, recorded_by: uid, updated: ts(), ...(extra.phone || {})},
  change: {number: num, previous, current, revision, recorded_by: uid, occurred: ts(), ...(extra.change || {})}});
const linked = id => ({status: 'linked', patientId: id, source: 'confirmed'});
const none = {status: 'unlinked', patientId: '', source: 'manual'};
function saveLink(uid, revision, current, previous, extra = {}, {withChange = true, number = num} = {}) {
  const db = as(uid), b = writeBatch(db), w = link(uid, revision, current, previous, extra);
  b.set(doc(db, 'pcm_phones', number), w.phone);
  if (withChange) b.set(doc(db, 'pcm_phone_changes', number + '__' + revision), {...w.change, number});
  return b.commit();
}
const facts = (extra = {}) => ({patientId: pid, patientMonth: pid + ':2026-12', period: '2026-12', number: num, started: '2026-12-22T10:15:00-0600',
  direction: 'Incoming', seconds: 372, ext: '1000', bucket: 'staff', active: true, ...extra});
const newCall = (extra = {}) => ({...facts(), excluded: false, excluded_reason: '', revision: 0, ...extra});
function exclude(uid, revision, excluded, reason, {withChange = true, extra = {}, changeExtra = {}} = {}) {
  const db = as(uid), b = writeBatch(db);
  b.update(doc(db, 'pcm_calls', call), {excluded, excluded_reason: reason, revision, recorded_by: uid, updated: ts(), ...extra});
  if (withChange) b.set(doc(db, 'pcm_call_changes', call + '__' + revision), {callId: call, patientId: pid, excluded, reason, revision, recorded_by: uid, occurred: ts(), ...changeExtra});
  return b.commit();
}

before(async () => { env = await initializeTestEnvironment({projectId: 'demo-hrg-pcm', firestore: {rules}}); });
after(async () => { await env.cleanup(); });
beforeEach(async () => {
  await env.clearFirestore();
  await env.withSecurityRulesDisabled(async ctx => {
    const db = ctx.firestore();
    for (const [uid, role] of [['ed', 'editor'], ['ed2', 'editor'], ['rd', 'reader'], ['pub', 'publisher'], ['adm', 'admin']]) await setDoc(doc(db, 'pcm_access', uid), {role});
    for (const id of [pid, other]) await setDoc(doc(db, 'pcm_patients', id), {patient: {id, patient: 'Example, Morgan'}});
  });
});

test('editor links a number to a PCM patient with an audit record', async () => {
  await assertSucceeds(saveLink('ed', 1, linked(pid), none));
});
test('a link without its audit record is refused', async () => {
  await assertFails(saveLink('ed', 1, linked(pid), none, {}, {withChange: false}));
});
test('linking to someone who is not a PCM patient is refused', async () => {
  await assertFails(saveLink('ed', 1, linked(ghost), none));
});
test('readers, strangers and signed-out users cannot link', async () => {
  await assertFails(saveLink('rd', 1, linked(pid), none));
  await assertFails(saveLink('nobody', 1, linked(pid), none));
  await assertFails(saveLink(null, 1, linked(pid), none));
});
test('the recorder cannot be forged and the audit record must tell the truth', async () => {
  await assertFails(saveLink('ed', 1, linked(pid), none, {phone: {recorded_by: 'ed2'}, change: {recorded_by: 'ed2'}}));
  await assertFails(saveLink('ed', 1, linked(pid), linked(other)));                       // wrong "previous"
  await assertFails(saveLink('ed', 1, linked(pid), none, {change: {current: linked(other)}})); // audit names another patient
});
test('bad numbers and extra fields are refused', async () => {
  await assertFails(saveLink('ed', 1, linked(pid), none, {}, {number: '555'}));
  await assertFails(saveLink('ed', 1, linked(pid), none, {phone: {note: 'x'}}));
  await assertFails(saveLink('ed', 1, {status: 'not_patient', patientId: pid, source: 'manual'}, none));
  await assertSucceeds(saveLink('ed', 1, {status: 'not_patient', patientId: '', source: 'manual'}, none));
});
test('relinking needs the next revision and the true previous value; history is immutable', async () => {
  await assertSucceeds(saveLink('ed', 1, linked(pid), none));
  await assertFails(saveLink('ed2', 1, linked(other), none));            // stale: someone already saved revision 1
  await assertFails(saveLink('ed2', 3, linked(other), linked(pid)));     // skips a revision
  await assertFails(saveLink('ed2', 2, linked(other), none));            // lies about previous
  await assertSucceeds(saveLink('ed2', 2, linked(other), linked(pid)));
  const db = as('ed');
  await assertFails(updateDoc(doc(db, 'pcm_phone_changes', num + '__1'), {revision: 9}));
  await assertFails(deleteDoc(doc(db, 'pcm_phone_changes', num + '__1')));
  await assertFails(deleteDoc(doc(db, 'pcm_phones', num)));
});
test('only the publisher creates calls, and only un-removed ones', async () => {
  await assertFails(setDoc(doc(as('ed'), 'pcm_calls', call), newCall()));
  await assertFails(setDoc(doc(as('pub'), 'pcm_calls', call), newCall({excluded: true, excluded_reason: 'x'})));
  await assertFails(setDoc(doc(as('pub'), 'pcm_calls', call), newCall({patientId: ghost, patientMonth: ghost + ':2026-12'})));
  await assertFails(setDoc(doc(as('pub'), 'pcm_calls', call), newCall({seconds: -5})));
  await assertFails(setDoc(doc(as('pub'), 'pcm_calls', 'not-a-call-id'), newCall()));
  await assertSucceeds(setDoc(doc(as('pub'), 'pcm_calls', call), newCall()));
});
test('staff remove and restore a call only with a reason and an audit record; call facts stay locked', async () => {
  await setDoc(doc(as('pub'), 'pcm_calls', call), newCall());
  await assertFails(exclude('ed', 1, true, ''));                               // no reason
  await assertFails(exclude('ed', 1, true, 'Scheduling call', {withChange: false}));
  await assertFails(exclude('ed', 1, true, 'Scheduling call', {extra: {seconds: 9999}}));
  await assertFails(exclude('ed', 1, true, 'Scheduling call', {extra: {patientId: other}}));
  await assertFails(exclude('ed', 1, true, 'Scheduling call', {changeExtra: {recorded_by: 'ed2'}}));
  await assertFails(exclude('rd', 1, true, 'Scheduling call'));
  await assertFails(exclude('ed', 2, true, 'Scheduling call'));                 // skips a revision
  await assertSucceeds(exclude('ed', 1, true, 'Scheduling call'));
  await assertFails(exclude('ed2', 1, false, ''));                              // stale revision
  await assertFails(exclude('ed2', 2, true, 'again'));                          // not a change
  await assertSucceeds(exclude('ed2', 2, false, ''));
  await assertFails(updateDoc(doc(as('ed'), 'pcm_call_changes', call + '__1'), {reason: 'edited'}));
  await assertFails(deleteDoc(doc(as('ed'), 'pcm_calls', call)));
});
test('publisher refreshes call facts without touching a staff removal', async () => {
  await setDoc(doc(as('pub'), 'pcm_calls', call), newCall());
  await exclude('ed', 1, true, 'Scheduling call');
  await assertSucceeds(updateDoc(doc(as('pub'), 'pcm_calls', call), {seconds: 380, active: false}));
  await assertFails(updateDoc(doc(as('pub'), 'pcm_calls', call), {excluded: false}));
  await assertFails(updateDoc(doc(as('pub'), 'pcm_calls', call), {seconds: 380, excluded_reason: 'rewritten'}));
  const saved = (await getDoc(doc(as('rd'), 'pcm_calls', call))).data();
  if (saved.excluded !== true || saved.excluded_reason !== 'Scheduling call' || saved.seconds !== 380) throw Error('removal was not preserved');
});
test('reads need a PCM role', async () => {
  await env.withSecurityRulesDisabled(async ctx => {
    const db = ctx.firestore();
    await setDoc(doc(db, 'pcm_calls', call), newCall()); await setDoc(doc(db, 'pcm_phones', num), {...linked(pid), revision: 1});
    await setDoc(doc(db, 'pcm_call_meta', 'current'), {run: 'r1'}); await setDoc(doc(db, 'pcm_call_chunks', 'r1:0'), {run: 'r1'});
  });
  for (const [bucket, id] of [['pcm_calls', call], ['pcm_phones', num], ['pcm_call_meta', 'current'], ['pcm_call_chunks', 'r1:0']]) {
    await assertSucceeds(getDoc(doc(as('rd'), bucket, id)));
    await assertFails(getDoc(doc(as('nobody'), bucket, id)));
    await assertFails(getDoc(doc(as(null), bucket, id)));
  }
});
test('queue and summary are publisher-only writes', async () => {
  await assertFails(setDoc(doc(as('ed'), 'pcm_call_meta', 'current'), {run: 'x'}));
  await assertFails(setDoc(doc(as('ed'), 'pcm_call_chunks', 'x:0'), {run: 'x'}));
  await assertSucceeds(setDoc(doc(as('pub'), 'pcm_call_chunks', 'x:0'), {run: 'x'}));
  await assertSucceeds(setDoc(doc(as('pub'), 'pcm_call_meta', 'current'), {run: 'x'}));
  await assertFails(updateDoc(doc(as('pub'), 'pcm_call_chunks', 'x:0'), {run: 'y'}));   // chunks are immutable
  await assertSucceeds(deleteDoc(doc(as('pub'), 'pcm_call_chunks', 'x:0')));
});
test('existing activity rule still works inside the combined ruleset', async () => {
  const id = '12345678-1234-1234-1234-123456789012';
  await assertSucceeds(setDoc(doc(as('ed'), 'pcm_activities', id), {patientId: pid, patientMonth: pid + ':2026-12', period: '2026-12', actor: 'Example staff', minutes: 5, note: 'Synthetic', recorded_by: 'ed', occurred: ts()}));
  await assertFails(setDoc(doc(as('rd'), 'pcm_activities', id.replace('1', '2')), {patientId: pid, patientMonth: pid + ':2026-12', period: '2026-12', actor: 'x', minutes: 5, note: 'x', recorded_by: 'rd', occurred: ts()}));
});
