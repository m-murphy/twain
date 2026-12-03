#!/usr/bin/env node
/**
 * `build_plate_provenance_json` input-source contract test (Node, no FASTQ data needed).
 *
 * Build first: `wasm-pack build wasm --release --target nodejs --out-dir pkg-node`.
 * Run: `node wasm/test_provenance_node.mjs`.
 */

import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const wasm = require('./pkg-node/twain_wasm.js');

const AMPLICON = 'target_name\tfwd_primer\trev_primer\tpool\nLOC1\tACGT\tTGCA\t1A\n';
const REFERENCE = '>LOC1\nACGTACGTAAAA\n';
const CALIBRATION = '# run: RUN\n# samples: 2\n# min_parent: 25\n';

/** All original arguments; `extra` are appended after them (the trailing `input_sources_json`). */
function build(...extra) {
  return wasm.build_plate_provenance_json(
    'RUN', AMPLICON, REFERENCE, null, null, CALIBRATION, false, null, null, null, false, null, false, null,
    ...extra
  );
}

const SOURCES = [
  {
    sample: 'S1',
    provider: 'basespace',
    mates: [
      { mate: 1, name: 'S1_R1.fastq.gz', bytes: 123, uri: 'basespace://files/11', bytes_verified: true, md5_verified: false },
      { mate: 2, name: 'S1_R2.fastq.gz', bytes: 456, uri: 'basespace://files/12', bytes_verified: true, md5_verified: false },
    ],
    attributes: { project: 'P', dataset: 'D' },
  },
];

let failures = 0;
function test(name, fn) {
  try {
    fn();
    console.log(`  PASS ${name}`);
  } catch (e) {
    failures += 1;
    console.error(`  FAIL ${name}\n${e.stack ?? e}`);
  }
}

test('omitting or passing null leaves output unchanged and without input_sources', () => {
  const omitted = build();
  assert.equal(build(null), omitted);
  assert.equal(build(undefined), omitted);
  assert.ok(!omitted.includes('input_sources'));
});

test('emits input_sources deterministically with sorted attributes', () => {
  const json = build(JSON.stringify(SOURCES));
  assert.equal(build(JSON.stringify(SOURCES)), json);
  const parsed = JSON.parse(json);
  assert.deepEqual(Object.keys(parsed).at(-1), 'input_sources');
  assert.deepEqual(parsed.input_sources[0].mates[0], SOURCES[0].mates[0]);
  assert.deepEqual(Object.keys(parsed.input_sources[0].attributes), ['dataset', 'project']);
  // Everything before input_sources is byte-identical to the omitted form.
  const base = build();
  assert.ok(json.startsWith(base.slice(0, base.lastIndexOf('\n}'))));
});

test('rejects unknown keys, unknown providers and bad mates', () => {
  const bad = [
    [{ ...SOURCES[0], token: 'x' }],
    [{ ...SOURCES[0], mates: [{ ...SOURCES[0].mates[0], url: 'https://x' }] }],
    [{ ...SOURCES[0], provider: 'ftp' }],
    [{ ...SOURCES[0], mates: [{ ...SOURCES[0].mates[0], mate: 3 }] }],
  ];
  for (const b of bad) assert.throws(() => build(JSON.stringify(b)), /input_sources/);
  assert.throws(() => build('not json'), /input_sources/);
});

if (failures > 0) process.exit(1);
console.log('build_plate_provenance_json input_sources: all passed');
