import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { compileBench, fit, held, makeDialPlan, makePlan } from './bench.js';

const directory = await mkdtemp(join(tmpdir(), 'flowglass-demo-'));
try {
  const [first, second] = compileBench(directory);
  const [third, fourth] = compileBench(directory, [3, 4]);
  const cli = fileURLToPath(new URL('../cli/main.js', import.meta.url));
  const plan = makePlan();
  const planFile = join(directory, 'plan.json');
  await writeFile(planFile, JSON.stringify(plan));
  const dialPlan = makeDialPlan();
  const dialPlanFile = join(directory, 'dial-plan.json');
  await writeFile(dialPlanFile, JSON.stringify(dialPlan));
  const local = join(directory, 'archive');
  const remote = join(directory, 'other-workbench');
  function cliAt(location, ...args) {
    return JSON.parse(execFileSync(process.execPath, [cli, '--archive', location, ...args],
      { timeout: 8500, encoding: 'utf8' }));
  }
  const call = (...args) => cliAt(local, ...args);
  async function gather(binary, probeIds, benchPlan = planFile, device = 'intake-02') {
    const acquired = call('acquire-trusted', binary, device, benchPlan, ...probeIds);
    const file = join(directory, acquired.identity + '.json');
    await writeFile(file, JSON.stringify(acquired.document));
    return call('submit', benchPlan, file);
  }
  const narrow = await gather(first, ['zero']);
  const ambiguous = call('analyze', narrow.id);
  assert.equal(ambiguous.outcome, 'ambiguous');
  assert.equal(call('issue', narrow.id).issued, false);
  const suggested = call('suggest', narrow.id);
  assert.equal(suggested.reason, 'distinguish-layouts');
  assert.ok(suggested.probes.some(probe => probe.probe === 'rise'));
  const trained = await gather(first, [suggested.probes[0].probe]);
  const checked = await gather(first, held);
  const afterFit = call('analyze', narrow.id, trained.id);
  assert.equal(afterFit.outcome, 'more-evidence');
  const approved = call('issue', narrow.id, trained.id, checked.id);
  assert.equal(approved.issued, true);
  const baseTrial = call('trial', checked.id, 'check-low');
  const reading = call('read', approved.saved, baseTrial.payload);
  assert.deepEqual(reading.values.map(item => [item.field, item.numerator]), [
    ['conductance', '312'], ['level', '-55'], ['temperature', '-18'],
  ]);
  const secondCapture = await gather(second, [...fit, ...held]);
  const other = call('issue', secondCapture.id);
  assert.equal(other.issued, true);
  const diff = call('compare', approved.saved, other.saved);
  assert.equal(diff.changedBuild, true);
  assert.equal(diff.readerCompatible, false);
  assert.equal(diff.fields.filter(item => item.kind === 'reader-change').length, 3);
  const secondTrial = call('trial', secondCapture.id, 'check-low');
  assert.notEqual(secondTrial.payload, baseTrial.payload);
  assert.deepEqual(call('read', other.saved, secondTrial.payload).values.map(item => item.numerator),
    reading.values.map(item => item.numerator));
  const transfer = call('export', approved.saved);
  const packageFile = join(directory, 'portable.json');
  await writeFile(packageFile, JSON.stringify(transfer));
  const imported = cliAt(remote, 'import', packageFile);
  assert.equal(imported.card, approved.saved);
  assert.deepEqual(cliAt(remote, 'read', imported.card, baseTrial.payload), reading);
  const dialBench = [dialPlanFile, 'drum-01'];
  const oldRun = await gather(third, ['s-350', 's-355', 's-362', 's-365', 's-mid'], ...dialBench);
  const newRun = await gather(fourth, ['s-368', 's-374', 's-380', 's-386', 's-746', 's-752', 's-758'], ...dialBench);
  const handover = call('review', oldRun.id, newRun.id);
  assert.equal(handover.reviewed, true);
  assert.equal(handover.review.connected, true);
  assert.equal(handover.review.segments.length, 1);
  assert.equal(handover.review.segments[0].direction, 'rising');
  assert.equal(handover.review.segments[0].crossings, 2);
  const lapTwo = handover.review.samples.find(sample => sample.probe === 's-746');
  assert.equal(lapTwo.position.numerator, '26');
  assert.equal(lapTwo.lap, 2);
  const oldDialCard = call('issue', oldRun.id);
  const newDialCard = call('issue', newRun.id);
  assert.equal(oldDialCard.issued, true);
  assert.equal(newDialCard.issued, true);
  const dialTrial = call('trial', newRun.id, 's-746');
  const dialReading = call('read', newDialCard.saved, dialTrial.payload);
  assert.equal(dialReading.values.find(item => item.field === 'drum').numerator, '26');
  const partial = await gather(fourth, ['s-374', 's-380', 's-386', 's-746', 's-752', 's-758'], ...dialBench);
  const broken = call('review', oldRun.id, partial.id);
  assert.equal(broken.reviewed, true);
  assert.equal(broken.review.connected, false);
  assert.equal(broken.review.insufficient.length, 1);
  assert.deepEqual(broken.review.insufficient[0].missing, ['s-368']);
  const reviewPackage = join(directory, 'review-package.json');
  await writeFile(reviewPackage, JSON.stringify(call('export', handover.saved)));
  const remoteReview = cliAt(remote, 'import', reviewPackage);
  assert.equal(remoteReview.review, handover.saved);
  const brokenPackage = join(directory, 'broken-review.json');
  await writeFile(brokenPackage, JSON.stringify(call('export', broken.saved)));
  const remoteBroken = cliAt(remote, 'import', brokenPackage);
  assert.equal(remoteBroken.review, broken.saved);
  const remoteHandover = cliAt(remote, 'review', oldRun.id, newRun.id);
  assert.equal(remoteHandover.saved, handover.saved);
  assert.equal(remoteHandover.review.connected, true);
  console.log(JSON.stringify({
    outcomes: [ambiguous.outcome, afterFit.outcome, approved.issued && 'qualified'],
    originalLayouts: ambiguous.search.layoutCount,
    discriminator: suggested.probes[0].probe,
    leftBuild: approved.card.build, rightBuild: other.card.build,
    samePhysicalReferences: reading.values.map(item => [item.field, item.numerator]),
    differentPayloads: [baseTrial.payload, secondTrial.payload],
    readerCompatible: diff.readerCompatible,
    portableCardVerified: imported.card === approved.saved,
    handover: {
      connected: handover.review.connected,
      generations: handover.review.groups.map(group => group.candidate),
      crossings: handover.review.segments[0].crossings,
      sameScaleDifferentLaps: [lapTwo.position.numerator, lapTwo.continuous.numerator],
      singleReadingStaysInLap: dialReading.values.find(item => item.field === 'drum').numerator,
      gapInsufficient: broken.review.insufficient.map(item => `${item.from}->${item.to}`),
      portableReviewVerified: remoteReview.review === handover.saved &&
        remoteBroken.review === broken.saved && remoteHandover.saved === handover.saved,
    },
  }, null, 2));
} finally {
  await rm(directory, { recursive: true, force: true });
}
