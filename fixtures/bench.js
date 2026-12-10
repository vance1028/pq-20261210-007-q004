import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { planIdentity, validatePlan } from '../protocol/plan.js';
import { validateRecord } from '../protocol/trials.js';
import { response } from '../protocol/wire.js';

const source = fileURLToPath(new URL('native/instrument.c', import.meta.url));

export function compileBench(directory, profiles = [1, 2]) {
  return profiles.map(profile => {
    const binary = join(directory, 'source-' + profile);
    execFileSync('clang', ['-O2', '-std=c17', '-Wall', '-Wextra', '-Werror',
      `-DPROFILE=${profile}`, source, '-o', binary], { timeout: 10000 });
    return binary;
  });
}

export function candidate(id, offset, encoding, scaleNum = 1, scaleDen = 1, bias = 0) {
  return { id, offset, encoding, scaleNum, scaleDen, bias };
}

export function probe(id, role, cost, level, temperature, conductance, reference) {
  const settings = { level, temperature, conductance };
  return { id, role, cost, settings, reference: { ...settings, ...reference } };
}

export const fit = ['zero', 'rise'];
export const held = ['check-low', 'check-high'];

export function rawPlan(options = {}) {
  return {
    schema: 1,
    id: 'intake-register',
    payloadBytes: 12,
    maxCost: 14,
    minimum: { fit: 2, verify: 2 },
    fields: [
      { id: 'level', unit: 'mm', candidates: [
        candidate('a-level', 0, 'i16le'), candidate('a-reversed', 0, 'i16be'),
        candidate('b-level', 4, 'i16be'), candidate('temperature-alias', 0, 'i16le', 2, 1),
      ] },
      { id: 'temperature', unit: 'degc', candidates: [
        candidate('a-temperature', 2, 'i16be', 1, 10), candidate('a-reversed', 2, 'i16le', 1, 10),
        candidate('b-temperature', 0, 'i16le'), candidate('b-unsigned', 0, 'u16le'),
      ] },
      { id: 'conductance', unit: 'us', candidates: [
        candidate('a-conductance', 6, 'u16le', 1, 1, -100), candidate('a-unbiased', 6, 'u16le'),
        candidate('b-conductance', 8, 'u16be', 1, 2), candidate('b-reversed', 8, 'u16le', 1, 2),
      ] },
    ],
    probes: [
      probe('zero', 'fit', 1, 0, 0, 0),
      probe('rise', 'fit', 2, 279, -15, 131),
      probe('repeat-zero', 'offer', 1, 0, 0, 0),
      probe('negative', 'offer', 2, -302, -21, 749),
      probe('positive', 'offer', 4, 501, 37, 1200),
      probe('check-low', 'verify', 2, -55, -18, 312),
      probe('check-high', 'verify', 3, 621, 63, 912),
    ],
    ...options,
  };
}

export const makePlan = options => validatePlan(rawPlan(options));

export function record(plan, trials, { device = 'intake-02', build = 'a'.repeat(64) } = {}) {
  return {
    schema: 1,
    device,
    build,
    plan: planIdentity(plan),
    trials: trials.map(([id, payload], index) => ({ id, frame: response(index + 1, payload).toString('hex') })),
  };
}

export function synthetic(plan, trialIds, variant = 1, alternatives = {}, identity = {}) {
  const found = new Map(plan.probes.map(item => [item.id, item]));
  const trials = trialIds.map(id => [id, alternatives[id] ?? payloadFor(found.get(id).settings, variant)]);
  return validateRecord(record(plan, trials, identity), plan);
}

export function payloadFor({ level, temperature, conductance }, variant = 1) {
  const payload = Buffer.alloc(12);
  payload.set([0x13, 0x29], 4);
  payload.set([0x2c, 0x09], 10);
  if (variant === 1) {
    payload.writeInt16LE(level, 0);
    payload.writeInt16BE(temperature * 10, 2);
    payload.writeUInt16LE(conductance + 100, 6);
  } else {
    payload.writeInt16LE(temperature, 0);
    payload.writeInt16BE(level, 4);
    payload.writeUInt16BE(conductance * 2, 8);
  }
  return payload;
}

export function dialProbe(id, role, cost, level, temperature, drum = level) {
  return {
    id,
    role,
    cost,
    settings: { level, temperature, conductance: 0 },
    reference: { drum, temperature },
  };
}

export const dialSeries = ['s-350', 's-355', 's-362', 's-365', 's-mid', 's-368',
  's-374', 's-380', 's-386', 's-746', 's-752', 's-758'];

export function rawDialPlan(options = {}) {
  return {
    schema: 1,
    id: 'drum-handover',
    payloadBytes: 12,
    maxCost: 10,
    minimum: { fit: 2, verify: 2 },
    fields: [
      { id: 'drum', unit: 'deg', cycle: { period: 360 }, candidates: [
        candidate('g3-drum', 0, 'u16le'),
        candidate('g3-drum-be', 0, 'u16be'),
        candidate('g3-drum-tenths', 0, 'u16le', 1, 10),
        candidate('g4-drum', 2, 'u16be', 1, 10),
        candidate('g4-drum-le', 2, 'u16le', 1, 10),
      ] },
      { id: 'temperature', unit: 'degc', candidates: [
        candidate('g3-temperature', 2, 'i16le', 1, 10),
        candidate('g3-temperature-be', 2, 'i16be', 1, 10),
        candidate('g4-temperature', 0, 'i16be', 1, 10),
        candidate('g4-temperature-le', 0, 'i16le', 1, 10),
      ] },
    ],
    probes: [
      dialProbe('s-350', 'fit', 1, 350, -10),
      dialProbe('s-355', 'fit', 1, 355, -9),
      dialProbe('s-362', 'verify', 1, 362, -8),
      dialProbe('s-365', 'verify', 1, 365, -7),
      dialProbe('s-mid', 'offer', 1, 367, -6, null),
      dialProbe('s-368', 'fit', 1, 368, -6),
      dialProbe('s-374', 'fit', 1, 374, -5),
      dialProbe('s-380', 'verify', 1, 380, -4),
      dialProbe('s-386', 'verify', 1, 386, -3),
      dialProbe('s-746', 'offer', 1, 746, -2),
      dialProbe('s-752', 'fit', 1, 752, -1),
      dialProbe('s-758', 'verify', 1, 758, 0),
    ],
    succession: { field: 'drum', series: dialSeries },
    ...options,
  };
}

export const makeDialPlan = options => validatePlan(rawDialPlan(options));

export function dialPayloadFor({ level, temperature }, variant = 3) {
  const payload = Buffer.alloc(12);
  payload.set([0x13, 0x29], 4);
  payload.set([0x2c, 0x09], 10);
  const wrapped = ((level % 360) + 360) % 360;
  if (variant === 3) {
    payload.writeUInt16LE(wrapped, 0);
    payload.writeInt16LE(temperature * 10, 2);
  } else {
    payload.writeInt16BE(temperature * 10, 0);
    payload.writeUInt16BE(wrapped * 10, 2);
  }
  return payload;
}

export function dialSynthetic(plan, trialIds, variant = 3, alternatives = {}, identity = {}) {
  const found = new Map(plan.probes.map(item => [item.id, item]));
  const trials = trialIds.map(id => [id, alternatives[id] ?? dialPayloadFor(found.get(id).settings, variant)]);
  return validateRecord(record(plan, trials, identity), plan);
}
