import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiRequestError, CantonStreamsApi } from './client.js';

const base = 'http://localhost:4000';

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('batch member client calls', () => {
  const fetchMock = vi.fn();
  const client = new CantonStreamsApi(base, () => 'test-token');

  beforeEach(() => {
    fetchMock.mockReset();
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('posts the new per-period amount and returns the replacement member', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse(200, {
        oldStreamId: 'batch-1.r2',
        newStreamId: 'batch-1.r2-2',
        amountPerPeriod: '12',
        periods: 4,
        startTime: '2026-12-11T07:10:00.000Z',
      }),
    );

    const result = await client.changeDistributionAmount('member-cid', ' 12 ');

    expect(result.newStreamId).toBe('batch-1.r2-2');
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe(`${base}/api/distributions/member-cid/change-amount`);
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body)).toEqual({ amountPerPeriod: '12' });
  });

  it('rejects an invalid amount before calling the proxy', async () => {
    await expect(client.changeDistributionAmount('member-cid', '0')).rejects.toThrow(
      'greater than zero',
    );
    await expect(client.changeDistributionAmount('member-cid', 'abc')).rejects.toThrow(
      'greater than zero',
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('surfaces the insufficient reserve explanation with its reason', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse(409, {
        error: 'The increase needs 8 more than the 4 still unused in this batch reservation',
        reason: 'insufficient_reserve',
      }),
    );

    const error = await client.changeDistributionAmount('member-cid', '20').catch((err) => err);

    expect(error).toBeInstanceOf(ApiRequestError);
    expect(error).toMatchObject({
      status: 409,
      reason: 'insufficient_reserve',
      message: 'The increase needs 8 more than the 4 still unused in this batch reservation',
    });
  });

  it('explains when the recipient payments have already ended', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse(409, { error: 'This batch stream is already closed', reason: 'distribution_closed' }),
    );

    const error = await client.changeDistributionAmount('member-cid', '20').catch((err) => err);

    expect(error).toMatchObject({ reason: 'distribution_closed' });
    expect((error as Error).message).toContain('already ended');
  });

  it('routes batch-level actions to the batch endpoints', async () => {
    fetchMock.mockImplementation(async () => jsonResponse(200, { updated: [], cancelled: [], released: [] }));

    await client.setBatchState('batch-1', 'pause');
    await client.cancelBatch('batch-1');
    await client.pauseDistribution('member-cid');
    await client.stopDistributionMember('member-cid');

    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      `${base}/api/batches/batch-1/state`,
      `${base}/api/batches/batch-1/cancel`,
      `${base}/api/distributions/member-cid/pause`,
      `${base}/api/distributions/member-cid/cancel`,
    ]);
    expect(JSON.parse(fetchMock.mock.calls[0]![1].body)).toEqual({ action: 'pause' });
  });
});
