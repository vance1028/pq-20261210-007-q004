import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import test from 'node:test';
import { EvidenceArchive } from '../evidence/archive.js';
import { exportTransfer, importTransfer, verifyTransfer } from '../evidence/transfer.js';
import { agrees, predict } from '../inference/encoding.js';
import { translate } from '../lab/cards.js';
import { acquireTrusted } from '../protocol/acquire.js';
import { validatePlan } from '../protocol/plan.js';
import { validateRecord } from '../protocol/trials.js';
import { fingerprint } from '../protocol/rules.js';
import {
  candidate, compileBench, dialPayloadFor, dialProbe, dialSynthetic,
  makeDialPlan, makePlan, rawDialPlan, synthetic,
} from '../fixtures/bench.js';

const oldIds = ['s-350', 's-355', 's-362', 's-365', 's-mid'];
const newIds = ['s-368', 's-374', 's-380', 's-386', 's-746', 's-752', 's-758'];
const gapIds = ['s-374', 's-380', 's-386', 's-746', 's-752', 's-758'];
const OLD = { build: 'c'.repeat(64) };
const NEW = { build: 'd'.repeat(64) };

async function lab(t) {
  const root = await mkdtemp(join(tmpdir(), 'flowglass-succession-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const vault = new EvidenceArchive(join(root, 'archive'));
  const plan = makeDialPlan();
  const submit = (ids, variant, identity = {}) =>
    vault.submit(plan, dialSynthetic(plan, ids, variant, {}, identity));
  return { root, vault, plan, submit };
}

test('circular fields require a clean wrap representation and an aligned zero', () => {
  const badWrap = rawDialPlan();
  badWrap.fields[0].candidates[0] = candidate('g3-drum', 0, 'u16le', 7, 1);
  assert.throws(() => validatePlan(badWrap), /cannot represent the drum wrap cleanly/);
  const badZero = rawDialPlan();
  badZero.fields[0].candidates[0] = candidate('g3-drum', 0, 'u16le', 1, 1, 5);
  assert.throws(() => validatePlan(badZero), /zero does not align with the drum scale/);
  const badCapacity = rawDialPlan();
  badCapacity.fields[0].candidates[0] = candidate('g3-drum', 0, 'u8');
  assert.throws(() => validatePlan(badCapacity), /cannot hold a full drum revolution/);
  const plan = makeDialPlan();
  assert.equal(plan.fields[0].cycle.period, 360);
  assert.deepEqual(plan.succession.field, 'drum');
});

test('succession series must reference a circular field and planned probes', () => {
  const noCycle = rawDialPlan();
  noCycle.succession = { field: 'temperature', series: ['s-350', 's-355'] };
  assert.throws(() => validatePlan(noCycle), /temperature is not circular/);
  const unknownField = rawDialPlan();
  unknownField.succession = { field: 'missing', series: ['s-350', 's-355'] };
  assert.throws(() => validatePlan(unknownField), /missing is not declared/);
  const unknownProbe = rawDialPlan();
  unknownProbe.succession.series = ['s-350', 's-unknown'];
  assert.throws(() => validatePlan(unknownProbe), /s-unknown is not in the calibration plan/);
  const repeated = rawDialPlan();
  repeated.succession.series = ['s-350', 's-350'];
  assert.throws(() => validatePlan(repeated), /duplicate series probe/);
  const short = rawDialPlan();
  short.succession.series = ['s-350'];
  assert.throws(() => validatePlan(short), /succession series must have/);
});

test('circular agreement is modular while plain reading stays exact', () => {
  const drum = candidate('g3-drum', 0, 'u16le');
  assert.equal(agrees(2, drum, 362, 360), true);
  assert.equal(agrees(2, drum, 362), false);
  assert.equal(agrees(2, drum, 363, 360), false);
  assert.equal(agrees(2, drum, -358, 360), true);
  assert.equal(predict(362, drum, 360).toString('hex'), '0200');
  assert.equal(predict(362, drum).toString('hex'), '6a01');
  const tenths = candidate('g4-drum', 2, 'u16be', 1, 10);
  assert.equal(predict(362, tenths, 360).toString('hex'), '0014');
});

test('handover review stitches generations and records laps across zero', async t => {
  const { vault, submit } = await lab(t);
  const before = await submit(oldIds, 3, OLD);
  const after = await submit(newIds, 4, NEW);
  const result = await vault.review([before.id, after.id]);
  assert.equal(result.reviewed, true);
  const { review } = result;
  assert.equal(review.connected, true);
  assert.deepEqual(review.groups.map(group => group.candidate), ['g3-drum', 'g4-drum']);
  assert.deepEqual(review.unsampled, []);
  assert.equal(review.segments.length, 1);
  assert.equal(review.segments[0].direction, 'rising');
  assert.equal(review.segments[0].crossings, 2);
  assert.deepEqual(review.segments[0].range.low, { numerator: '350', denominator: '1' });
  assert.deepEqual(review.segments[0].range.high, { numerator: '758', denominator: '1' });
  const wrap = review.steps.find(step => step.from === 's-355' && step.to === 's-362');
  assert.equal(wrap.basis, 'reference');
  assert.equal(wrap.crossings, 1);
  const lap = review.steps.find(step => step.from === 's-386' && step.to === 's-746');
  assert.equal(lap.movement.numerator, '360');
  assert.equal(lap.crossings, 1);
  const first = review.samples.find(sample => sample.probe === 's-386');
  const second = review.samples.find(sample => sample.probe === 's-746');
  assert.equal(first.position.numerator, '26');
  assert.equal(second.position.numerator, '26');
  assert.equal(first.lap, 1);
  assert.equal(second.lap, 2);
  assert.equal(second.continuous.numerator, '746');
  const again = await vault.review([after.id, before.id]);
  assert.equal(again.saved, result.saved);
  assert.equal(again.reused, true);
});

test('issued cards still read single scales while the review keeps laps', async t => {
  const { vault, submit } = await lab(t);
  const after = await submit(newIds, 4, NEW);
  const issued = await vault.issue([after.id]);
  assert.equal(issued.issued, true);
  const { record } = await vault.load(after.id);
  const trial = record.trials.find(item => item.id === 's-746');
  const { plan, card } = await vault.useCard(issued.saved);
  const reading = translate(plan, card, trial.payload.toString('hex'));
  assert.equal(reading.values.find(item => item.field === 'drum').numerator, '26');
  assert.equal(reading.values.find(item => item.field === 'temperature').numerator, '-2');
});

test('a missing stretch with only one end referenced stays unproven', async t => {
  const { vault, submit } = await lab(t);
  const before = await submit(oldIds, 3, OLD);
  const partial = await submit(gapIds, 4, NEW);
  const result = await vault.review([before.id, partial.id]);
  assert.equal(result.reviewed, true);
  const { review } = result;
  assert.equal(review.connected, false);
  assert.equal(review.segments.length, 2);
  assert.ok(review.segments.every(segment => segment.status === 'confirmed'));
  assert.equal(review.insufficient.length, 1);
  const [gap] = review.insufficient;
  assert.equal(gap.from, 's-mid');
  assert.equal(gap.to, 's-374');
  assert.equal(gap.reason, 'gap');
  assert.deepEqual(gap.missing, ['s-368']);
  assert.deepEqual(gap.plausible.forward, { numerator: '7', denominator: '1' });
  assert.deepEqual(gap.plausible.backward, { numerator: '-353', denominator: '1' });
  assert.equal((await vault.issue([before.id])).issued, true);
  assert.equal((await vault.issue([partial.id])).issued, true);
});

test('known readings at both ends bridge a missing stretch', async t => {
  const { vault, submit } = await lab(t);
  const before = await submit(['s-350', 's-355', 's-362', 's-365'], 3, OLD);
  const after = await submit(newIds, 4, NEW);
  const { review } = await vault.review([before.id, after.id]);
  assert.equal(review.connected, true);
  const bridged = review.steps.find(step => step.from === 's-365' && step.to === 's-368');
  assert.equal(bridged.basis, 'reference');
  assert.deepEqual(bridged.missing, ['s-mid']);
  assert.equal(bridged.movement.numerator, '3');
  assert.deepEqual(review.unsampled, ['s-mid']);
});

test('a probe observed by both generations stitches with no movement', async t => {
  const { vault, submit } = await lab(t);
  const before = await submit(['s-350', 's-355', 's-362', 's-365'], 3, OLD);
  const after = await submit(['s-365', ...newIds], 4, NEW);
  const { review } = await vault.review([before.id, after.id]);
  assert.equal(review.connected, true);
  assert.equal(review.samples.filter(sample => sample.probe === 's-365').length, 2);
  const stitch = review.steps.find(step => step.from === 's-365' && step.to === 's-365');
  assert.equal(stitch.movement.numerator, '0');
  assert.equal(stitch.direction, 'steady');
});

test('a generation that cannot pass on its own blocks the review', async t => {
  const { vault, submit } = await lab(t);
  const weak = await submit(['s-350', 's-355'], 3, OLD);
  const after = await submit(newIds, 4, NEW);
  const result = await vault.review([weak.id, after.id]);
  assert.equal(result.reviewed, false);
  const [first, second] = result.groups;
  assert.equal(first.outcome, 'more-evidence');
  assert.equal(second.outcome, 'qualified');
});

test('an exact half-turn between dense observations cannot be decided', async t => {
  const root = await mkdtemp(join(tmpdir(), 'flowglass-tie-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const vault = new EvidenceArchive(join(root, 'archive'));
  const plan = makeDialPlan({
    probes: [
      dialProbe('t-010', 'fit', 1, 10, -10),
      dialProbe('t-020', 'fit', 1, 20, -9),
      dialProbe('t-030', 'verify', 1, 30, -8),
      dialProbe('t-040', 'verify', 1, 40, -7),
      dialProbe('h-low', 'offer', 1, 10, -6, null),
      dialProbe('h-high', 'offer', 1, 190, -5, null),
    ],
    succession: { field: 'drum', series: ['t-010', 't-020', 't-030', 't-040', 'h-low', 'h-high'] },
  });
  const capture = await vault.submit(plan, dialSynthetic(plan,
    ['t-010', 't-020', 't-030', 't-040', 'h-low', 'h-high'], 3));
  const { review } = await vault.review([capture.id]);
  assert.equal(review.connected, false);
  assert.equal(review.insufficient.length, 1);
  assert.equal(review.insufficient[0].reason, 'half-turn');
  assert.deepEqual(review.insufficient[0].plausible.forward, { numerator: '180', denominator: '1' });
  assert.deepEqual(review.insufficient[0].plausible.backward, { numerator: '-180', denominator: '1' });
});

test('a dense assumption that lands on the wrong lap is reported as a conflict', async t => {
  const root = await mkdtemp(join(tmpdir(), 'flowglass-conflict-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const vault = new EvidenceArchive(join(root, 'archive'));
  const plan = makeDialPlan({
    probes: [
      dialProbe('r-010', 'fit', 1, 10, -10),
      dialProbe('r-350', 'fit', 1, 350, -9),
      dialProbe('v-030', 'verify', 1, 30, -8),
      dialProbe('v-040', 'verify', 1, 40, -7),
      dialProbe('m-200', 'offer', 1, 200, -6, null),
    ],
    succession: { field: 'drum', series: ['r-010', 'm-200', 'r-350'] },
  });
  const capture = await vault.submit(plan, dialSynthetic(plan,
    ['r-010', 'r-350', 'v-030', 'v-040', 'm-200'], 3));
  const { review } = await vault.review([capture.id]);
  assert.equal(review.connected, false);
  assert.equal(review.segments.length, 1);
  assert.equal(review.segments[0].status, 'contradicted');
  assert.deepEqual(review.contradictions, [
    { probe: 'r-350', reference: 350, unwrapped: { numerator: '-10', denominator: '1' } },
  ]);
});

test('a portable review re-checks connected and insufficient results elsewhere', async t => {
  const { root, vault, submit } = await lab(t);
  const before = await submit(oldIds, 3, OLD);
  const after = await submit(newIds, 4, NEW);
  const partial = await submit(gapIds, 4, NEW);
  const connected = await vault.review([before.id, after.id]);
  const broken = await vault.review([before.id, partial.id]);
  const remote = new EvidenceArchive(join(root, 'remote'));
  for (const reviewed of [connected, broken]) {
    const packet = await exportTransfer(vault, reviewed.saved);
    assert.equal(packet.reviewFile, reviewed.saved);
    const checked = verifyTransfer(packet);
    assert.equal(checked.review.id, reviewed.review.id);
    const imported = await importTransfer(remote, packet);
    assert.equal(imported.review, reviewed.saved);
  }
  const again = await importTransfer(remote, await exportTransfer(vault, broken.saved));
  assert.equal(again.reusedReview, true);
  const { review } = await remote.useReview(broken.saved);
  assert.equal(review.connected, false);
  assert.equal(review.insufficient.length, 1);
  assert.equal(review.segments.length, 2);
});

test('a substituted or rewritten portable review cannot validate', async t => {
  const { root, vault, submit } = await lab(t);
  const before = await submit(oldIds, 3, OLD);
  const after = await submit(newIds, 4, NEW);
  const connected = await vault.review([before.id, after.id]);
  const packet = await exportTransfer(vault, connected.saved);
  const sink = new EvidenceArchive(join(root, 'empty'));
  const resign = value => {
    const { proof, ...data } = value;
    return { ...data, proof: fingerprint(data) };
  };
  const shortened = resign({ ...packet, sources: [packet.sources[0]] });
  await assert.rejects(importTransfer(sink, shortened), { code: 'TRANSFER_INTEGRITY', message: /review inventory/ });
  const rewritten = structuredClone(packet);
  rewritten.review.connected = false;
  await assert.rejects(importTransfer(sink, resign(rewritten)),
    { code: 'TRANSFER_INTEGRITY', message: /review digest disagrees/ });
  const forged = structuredClone(packet);
  const content = { ...forged.review };
  delete content.id;
  content.segments[0].crossings = 99;
  forged.review = { ...content, id: fingerprint(content) };
  forged.reviewFile = fingerprint(forged.review);
  await assert.rejects(importTransfer(sink, resign(forged)), { code: 'REVIEW_MISMATCH' });
  assert.equal((await sink.list()).length, 0);
});

test('captures from a plan without a succession series cannot be reviewed', async t => {
  const { vault } = await lab(t);
  const plan = makePlan();
  const capture = await vault.submit(plan, synthetic(plan, ['zero', 'rise']));
  await assert.rejects(vault.review([capture.id]), { code: 'PLAN_WITHOUT_SUCCESSION' });
});

test('independent devices still need the shared series to connect', async t => {
  const { vault, submit } = await lab(t);
  const before = await submit(oldIds, 3, { device: 'drum-old', ...OLD });
  const after = await submit(newIds, 4, { device: 'drum-new', ...NEW });
  const { review } = await vault.review([before.id, after.id]);
  assert.equal(review.connected, true);
  assert.deepEqual(review.groups.map(group => group.device), ['drum-old', 'drum-new']);
  const partial = await submit(gapIds, 4, { device: 'drum-new', ...NEW });
  const broken = await vault.review([before.id, partial.id]);
  assert.equal(broken.review.connected, false);
});

test('trusted dial builds produce native frames for both wrap representations', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'flowglass-dial-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const [third, fourth] = compileBench(directory, [3, 4]);
  const plan = makeDialPlan();
  const [before, after] = await Promise.all([
    acquireTrusted(third, 'drum-01', plan, ['s-362', 's-386']),
    acquireTrusted(fourth, 'drum-01', plan, ['s-362', 's-386']),
  ]);
  assert.notEqual(before.document.build, after.document.build);
  const oldRecord = validateRecord(before.document, plan);
  const newRecord = validateRecord(after.document, plan);
  assert.deepEqual(oldRecord.trials[0].payload, dialPayloadFor({ level: 362, temperature: -8 }, 3));
  assert.deepEqual(newRecord.trials[0].payload, dialPayloadFor({ level: 362, temperature: -8 }, 4));
  assert.notDeepEqual(newRecord.trials[0].payload, oldRecord.trials[0].payload);
});
