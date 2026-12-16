const UNKNOWN_CODES = new Set([
  'SUBMISSION_ALREADY_IN_FLIGHT',
  'DUPLICATE_COMMAND',
  'REQUEST_TIME_OUT',
  'DEADLINE_EXCEEDED',
  'PARTICIPANT_BACKPRESSURE',
  'SERVICE_NOT_RUNNING',
  'SERVER_IS_SHUTTING_DOWN',
]);

const UNKNOWN_GRPC = new Set([1, 2, 4, 6, 8, 10, 13, 14]);

export function submitOutcome(status, body) {
  if (!Number.isInteger(status) || status < 400) return 'unknown';
  if (status === 408 || status === 429 || status >= 500) return 'unknown';
  const code = String(body?.code ?? body?.errorCode ?? '').trim();
  if (UNKNOWN_CODES.has(code)) return 'unknown';
  const grpc = Number(body?.grpcCodeValue ?? body?.status?.code);
  if (UNKNOWN_GRPC.has(grpc)) return 'unknown';
  return 'rejected';
}

export class SubmitError extends Error {
  constructor(message, outcome) {
    super(message);
    this.outcome = outcome;
  }
}
