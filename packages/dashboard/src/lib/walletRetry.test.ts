import { describe, expect, it, vi } from 'vitest';
import { WalletReadFailedError, retryWalletRead } from './hostedWalletLedger.js';

describe('retryWalletRead', () => {
  it('retries a read the wallet did not complete, then succeeds', async () => {
    const read = vi
      .fn<() => Promise<string>>()
      .mockRejectedValueOnce(new WalletReadFailedError(new Error('Failed to get active contracts.')))
      .mockResolvedValueOnce('holdings');
    await expect(retryWalletRead(read, [0, 0])).resolves.toBe('holdings');
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('gives up after the last delay and does not retry other errors', async () => {
    const throttled = vi.fn<() => Promise<string>>().mockRejectedValue(new WalletReadFailedError(new Error('x')));
    await expect(retryWalletRead(throttled, [0, 0])).rejects.toBeInstanceOf(WalletReadFailedError);
    expect(throttled).toHaveBeenCalledTimes(3);
    const empty = vi.fn<() => Promise<string>>().mockRejectedValue(new Error('no spendable holdings'));
    await expect(retryWalletRead(empty, [0, 0])).rejects.toThrow('no spendable holdings');
    expect(empty).toHaveBeenCalledTimes(1);
  });
});
