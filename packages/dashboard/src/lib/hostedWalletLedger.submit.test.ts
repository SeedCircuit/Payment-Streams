import { describe, expect, it, vi } from 'vitest';

const ledgerApi = vi.fn();
const prepareExecuteAndWait = vi.fn();

vi.mock('../store/wallet/config.js', async (orig) => ({
  ...(await orig<typeof import('../store/wallet/config.js')>()),
  PROXY_AUTH: 'wallet-session',
}));

vi.mock('../store/wallet/index.js', () => ({
  walletClient: {
    capabilities: {
      ledgerApi: true,
      prepareExecuteAndWait: true,
      v2AllocationRequestUx: true,
      hostedMultiWallet: false,
      openSurfacesWalletUi: true,
    },
    ledgerApi,
    prepareExecuteAndWait,
  },
}));

const { isHostedLedgerAvailable, submitAndWait } = await import('./hostedWalletLedger.js');

describe('wallet submit through a dApp SDK wallet', () => {
  it('uses prepareExecuteAndWait and returns the update id', async () => {
    prepareExecuteAndWait.mockResolvedValue({
      tx: { status: 'executed', commandId: 'cmd-1', payload: { updateId: '1220abcdef', completionOffset: 42 } },
    });
    expect(isHostedLedgerAvailable()).toBe(true);
    const res = await submitAndWait([{ ExerciseCommand: {} }], 'alice::1220ab', {
      commandId: 'cmd-1',
      disclosedContracts: [{ contractId: 'd1' }],
      synchronizerId: 'global-domain::1220',
    });
    expect(res).toEqual({ updateId: '1220abcdef', completionOffset: 42, commandId: 'cmd-1' });
    expect(prepareExecuteAndWait).toHaveBeenCalledWith({
      commands: [{ ExerciseCommand: {} }],
      commandId: 'cmd-1',
      actAs: ['alice::1220ab'],
      readAs: ['alice::1220ab'],
      disclosedContracts: [{ contractId: 'd1' }],
      synchronizerId: 'global-domain::1220',
    });
    expect(ledgerApi).not.toHaveBeenCalled();
  });

  it('takes the synchronizer from the disclosed contracts when none is given', async () => {
    prepareExecuteAndWait.mockResolvedValue({ tx: { payload: { updateId: 'u2' } } });
    await submitAndWait([{}], 'alice::1220ab', {
      disclosedContracts: [{ contractId: 'd1', synchronizerId: 'global-domain::1220ff' }],
    });
    expect(prepareExecuteAndWait.mock.calls.at(-1)?.[0]).toMatchObject({
      synchronizerId: 'global-domain::1220ff',
    });
  });
});
