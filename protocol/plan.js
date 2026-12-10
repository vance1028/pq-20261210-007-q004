import { bytesFromHex, check, fingerprint, index, label, list, readBounded, parse, shape, shapeWith, sortIds, unique } from './rules.js';
import { CHANNELS, PAYLOAD_MAX, PAYLOAD_MIN } from './wire.js';
import { checkReferenceIndependence } from './coverage.js';

export const PLAN_BYTES = 128 * 1024;
export const FIELD_LIMIT = 6;
export const CANDIDATE_LIMIT = 24;
export const PROBE_LIMIT = 64;
export const ROLES = ['fit', 'verify', 'offer'];
export const ENCODINGS = {
  u8: { width: 1, signed: false, endian: 'LE' },
  i8: { width: 1, signed: true, endian: 'LE' },
  u16le: { width: 2, signed: false, endian: 'LE' },
  u16be: { width: 2, signed: false, endian: 'BE' },
  i16le: { width: 2, signed: true, endian: 'LE' },
  i16be: { width: 2, signed: true, endian: 'BE' },
  u32le: { width: 4, signed: false, endian: 'LE' },
  u32be: { width: 4, signed: false, endian: 'BE' },
  i32le: { width: 4, signed: true, endian: 'LE' },
  i32be: { width: 4, signed: true, endian: 'BE' },
};

function candidate(item, size) {
  shape(item, ['id', 'offset', 'encoding', 'scaleNum', 'scaleDen', 'bias'], 'candidate');
  label(item.id, 'candidate ID');
  check(Object.hasOwn(ENCODINGS, item.encoding), 'INVALID_PLAN', `unsupported encoding ${item.encoding}`);
  index(item.offset, 0, size - ENCODINGS[item.encoding].width, 'candidate offset');
  index(item.scaleNum, 1, 1000000, 'scale numerator');
  index(item.scaleDen, 1, 1000000, 'scale denominator');
  index(item.bias, -1000000, 1000000, 'bias');
  return item;
}

function wrapAlignment(field, cycle) {
  for (const item of field.candidates) {
    const { width } = ENCODINGS[item.encoding];
    const counts = BigInt(cycle.period) * BigInt(item.scaleDen);
    check(counts % BigInt(item.scaleNum) === 0n, 'INVALID_PLAN',
      `candidate ${item.id} cannot represent the ${field.id} wrap cleanly`);
    check(counts / BigInt(item.scaleNum) <= 2n ** BigInt(width * 8), 'INVALID_PLAN',
      `candidate ${item.id} cannot hold a full ${field.id} revolution`);
    check(BigInt(item.bias) % BigInt(cycle.period) === 0n, 'INVALID_PLAN',
      `candidate ${item.id} zero does not align with the ${field.id} scale`);
  }
}

function inspectField(item, size) {
  shapeWith(item, ['id', 'unit', 'candidates'], ['cycle'], 'field');
  label(item.id, 'field ID');
  label(item.unit, 'unit');
  const candidates = list(item.candidates, 1, CANDIDATE_LIMIT, `${item.id} candidates`)
    .map(entry => candidate(entry, size)).sort(sortIds);
  unique(candidates, value => value.id, `${item.id} candidate ID`);
  unique(candidates, ({ offset, encoding, scaleNum, scaleDen, bias }) =>
    [offset, encoding, scaleNum, scaleDen, bias].join('/'), `${item.id} candidate geometry`);
  const field = { ...item, candidates };
  if (item.cycle !== undefined) {
    shape(item.cycle, ['period'], `${item.id} cycle`);
    index(item.cycle.period, 2, 1000000, `${item.id} cycle period`);
    wrapAlignment(field, item.cycle);
  }
  return field;
}

function probe(item, fieldNames) {
  shape(item, ['id', 'role', 'cost', 'settings', 'reference'], 'probe');
  label(item.id, 'probe ID');
  check(ROLES.includes(item.role), 'INVALID_PLAN', `unsupported probe role ${item.role}`);
  index(item.cost, 1, 1000, 'probe cost');
  shape(item.settings, CHANNELS, 'probe settings');
  for (const name of CHANNELS) index(item.settings[name], -1000000, 1000000, name);
  shape(item.reference, fieldNames, 'probe reference');
  for (const field of fieldNames) {
    const value = item.reference[field];
    if (value !== null) index(value, -1000000, 1000000, `reference ${field}`);
  }
  check(Object.values(item.reference).some(value => value !== null), 'INVALID_PLAN',
    `probe ${item.id} has no independently known reference`);
  return item;
}

export function validatePlan(document) {
  shapeWith(document, ['schema', 'id', 'payloadBytes', 'maxCost', 'fields', 'probes', 'minimum'],
    ['succession'], 'calibration plan');
  check(document.schema === 1, 'INVALID_PLAN', 'only plan schema 1 is supported');
  label(document.id, 'plan ID');
  index(document.payloadBytes, PAYLOAD_MIN, PAYLOAD_MAX, 'payload bytes');
  index(document.maxCost, 1, 64000, 'maximum cost');
  const fields = list(document.fields, 1, FIELD_LIMIT, 'fields')
    .map(item => inspectField(item, document.payloadBytes)).sort(sortIds);
  unique(fields, item => item.id, 'field ID');
  const probes = list(document.probes, 2, PROBE_LIMIT, 'probes')
    .map(item => probe(item, fields.map(field => field.id))).sort(sortIds);
  unique(probes, item => item.id, 'probe ID');
  shape(document.minimum, ['fit', 'verify'], 'minimum evidence');
  for (const role of ['fit', 'verify']) {
    index(document.minimum[role], 1, 24, `minimum ${role}`);
  }
  checkReferenceIndependence(probes, fields, document.minimum);
  if (document.succession !== undefined) {
    shape(document.succession, ['field', 'series'], 'succession');
    label(document.succession.field, 'succession field');
    const field = fields.find(item => item.id === document.succession.field);
    check(field, 'INVALID_PLAN', `succession field ${document.succession.field} is not declared`);
    check(field.cycle, 'INVALID_PLAN', `succession field ${field.id} is not circular`);
    const series = list(document.succession.series, 2, PROBE_LIMIT, 'succession series')
      .map(id => label(id, 'series probe'));
    check(new Set(series).size === series.length, 'INVALID_PLAN', 'duplicate series probe');
    const planned = new Set(probes.map(item => item.id));
    for (const id of series) {
      check(planned.has(id), 'INVALID_PLAN', `series probe ${id} is not in the calibration plan`);
    }
  }
  return { ...document, fields, probes };
}

export function planIdentity(plan) {
  return fingerprint(plan);
}

export async function readPlan(path) {
  return validatePlan(parse(await readBounded(path, PLAN_BYTES, 'calibration plan'), 'calibration plan'));
}

export function payloadHex(value, plan) {
  return bytesFromHex(value, plan.payloadBytes, plan.payloadBytes, 'payload');
}
