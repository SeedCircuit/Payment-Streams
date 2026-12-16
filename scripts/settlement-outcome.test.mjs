import { test } from 'node:test';
import assert from 'node:assert/strict';
import { submitOutcome } from './settlement-outcome.mjs';

test('a ledger rejection of the command is definitive', () => {
  assert.equal(submitOutcome(404, { code: 'CONTRACT_NOT_FOUND', grpcCodeValue: 5 }), 'rejected');
  assert.equal(submitOutcome(400, { code: 'DAML_INTERPRETATION_ERROR', grpcCodeValue: 9 }), 'rejected');
  assert.equal(submitOutcome(403, {}), 'rejected');
});

test('timeouts, overload and server errors leave the outcome unknown', () => {
  assert.equal(submitOutcome(undefined, undefined), 'unknown');
  assert.equal(submitOutcome(408, {}), 'unknown');
  assert.equal(submitOutcome(429, {}), 'unknown');
  assert.equal(submitOutcome(500, {}), 'unknown');
  assert.equal(submitOutcome(503, { code: 'SERVICE_NOT_RUNNING' }), 'unknown');
  assert.equal(submitOutcome(504, {}), 'unknown');
});

test('a command that may already be on the ledger is not a rejection', () => {
  assert.equal(submitOutcome(409, { code: 'DUPLICATE_COMMAND', grpcCodeValue: 6 }), 'unknown');
  assert.equal(submitOutcome(409, { code: 'SUBMISSION_ALREADY_IN_FLIGHT', grpcCodeValue: 10 }), 'unknown');
  assert.equal(submitOutcome(400, { code: 'REQUEST_TIME_OUT', grpcCodeValue: 4 }), 'unknown');
  assert.equal(submitOutcome(400, { grpcCodeValue: 14 }), 'unknown');
});
