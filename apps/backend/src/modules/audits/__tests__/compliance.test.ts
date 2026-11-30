import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AuditVerdict } from '@aigov/shared-types';
import {
  clampScore,
  toVerdict,
  extractJsonObject,
  parseComplianceJson,
  scoreGuidelines,
} from '../compliance.ts';

test('clampScore: clamps out-of-range values into 0..100', () => {
  assert.equal(clampScore(-5), 0);
  assert.equal(clampScore(0), 0);
  assert.equal(clampScore(37.4), 37);
  assert.equal(clampScore(37.5), 38);
  assert.equal(clampScore(100), 100);
  assert.equal(clampScore(250), 100);
});

test('clampScore: invalid input yields null', () => {
  assert.equal(clampScore(null), null);
  assert.equal(clampScore(undefined), null);
  assert.equal(clampScore(NaN), null);
});

test('toVerdict: maps pass/fail and defaults unknown to warning', () => {
  assert.equal(toVerdict('pass'), AuditVerdict.PASS);
  assert.equal(toVerdict('fail'), AuditVerdict.FAIL);
  assert.equal(toVerdict('warning'), AuditVerdict.WARNING);
  assert.equal(toVerdict('garbage'), AuditVerdict.WARNING);
  assert.equal(toVerdict(undefined), AuditVerdict.WARNING);
  assert.equal(toVerdict(null), AuditVerdict.WARNING);
});

test('extractJsonObject: parses a bare JSON object', () => {
  const obj = extractJsonObject('{"verdict":"pass"}');
  assert.deepEqual(obj, { verdict: 'pass' });
});

test('extractJsonObject: strips markdown fences and surrounding prose', () => {
  const raw = 'Here is my result:\n```json\n{"verdict":"fail","totalViolations":2}\n```\nThanks!';
  assert.deepEqual(extractJsonObject(raw), { verdict: 'fail', totalViolations: 2 });
});

test('extractJsonObject: returns null for non-JSON', () => {
  assert.equal(extractJsonObject('no json here'), null);
  assert.equal(extractJsonObject(''), null);
});

test('parseComplianceJson: casts to the expected shape', () => {
  const out = parseComplianceJson<{ verdict: string; totalViolations: number }>(
    '```json\n{"verdict":"pass","totalViolations":1}\n```',
  );
  assert.deepEqual(out, { verdict: 'pass', totalViolations: 1 });
});

test('parseComplianceJson: returns null when unparseable', () => {
  assert.equal(parseComplianceJson<{ verdict: string }>('not json'), null);
});

test('scoreGuidelines: returns pass rate as a percentage', () => {
  assert.equal(scoreGuidelines(4, 1), 75);
  assert.equal(scoreGuidelines(2, 0), 100);
  assert.equal(scoreGuidelines(4, 4), 0);
});

test('scoreGuidelines: returns null when no guidelines are active', () => {
  assert.equal(scoreGuidelines(0, 0), null);
  assert.equal(scoreGuidelines(-1, 0), null);
});
