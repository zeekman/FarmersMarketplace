const mockPaymentOp = jest.fn((value) => value);
const mockSubmitTransaction = jest.fn().mockResolvedValue({ hash: 'tx-hash' });
const mockPaymentsCall = jest.fn();
const mockTransactionCall = jest.fn();
const mockStrictReceiveCall = jest.fn();
const mockStrictReceivePaths = jest.fn(() => ({ call: mockStrictReceiveCall }));
const mockPaymentsEndpoint = {
  forAccount: jest.fn(() => mockPaymentsEndpoint),
  order: jest.fn(() => mockPaymentsEndpoint),
  limit: jest.fn(() => mockPaymentsEndpoint),
  call: mockPaymentsCall,
};
const mockBuilder = {
  addOperation: jest.fn(() => mockBuilder), addMemo: jest.fn(() => mockBuilder),
  setTimeout: jest.fn(() => mockBuilder), build: jest.fn(() => ({ sign: jest.fn() })),
};
const mockSimulateContractCall = jest.fn();
jest.mock('../utils/stellar-contracts', () => ({
  simulateContractCall: (...args) => mockSimulateContractCall(...args),
}));
jest.mock('../config', () => ({
  platformFeePercent: 2.5, platformWalletPublicKey: 'GPLATFORM',
  platformFeeAccountSecret: null, feeBumpThresholdXlm: 1,
  sorobanEscrowContractId: 'CESCROW',
}));
jest.mock('../utils/stellar-accounts', () => ({ getBalance: jest.fn().mockResolvedValue(10) }));
jest.mock('../utils/stellar-config', () => ({
  StellarSdk: {
    BASE_FEE: '100', Asset: Object.assign(jest.fn(), { native: jest.fn(() => 'XLM') }),
    Keypair: { fromSecret: jest.fn(() => ({ publicKey: () => 'GSENDER' })) },
    Memo: { text: jest.fn((text) => text) }, Operation: { pathPaymentStrictReceive: mockPaymentOp },
    TransactionBuilder: jest.fn(() => mockBuilder),
  },
  server: {
    loadAccount: jest.fn().mockResolvedValue({}),
    submitTransaction: mockSubmitTransaction,
    strictReceivePaths: mockStrictReceivePaths,
    payments: jest.fn(() => mockPaymentsEndpoint),
    transactions: jest.fn(() => ({
      transaction: jest.fn((hash) => ({
        call: () => mockTransactionCall(hash),
      })),
    })),
  },
  networkPassphrase: 'test', isTestnet: true,
}));

const payments = require('../utils/stellar-payments');
const stellarConfig = require('../utils/stellar-config');

describe('stellar payments', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    payments.clearPlatformFeeBpsCache();
    stellarConfig.StellarSdk.Keypair.fromSecret.mockReturnValue({
      publicKey: () => 'GSENDER',
    });
    stellarConfig.StellarSdk.Asset.native.mockReturnValue('XLM');
    stellarConfig.StellarSdk.TransactionBuilder.mockImplementation(() => mockBuilder);
    stellarConfig.StellarSdk.Operation.pathPaymentStrictReceive.mockImplementation((value) => value);
    stellarConfig.server.loadAccount.mockResolvedValue({});
    stellarConfig.server.submitTransaction.mockResolvedValue({ hash: 'tx-hash' });
    mockStrictReceivePaths.mockReturnValue({ call: mockStrictReceiveCall });
    stellarConfig.server.payments.mockReturnValue(mockPaymentsEndpoint);
    stellarConfig.server.transactions.mockImplementation(() => ({
      transaction: jest.fn((hash) => ({
        call: () => mockTransactionCall(hash),
      })),
    }));
    mockPaymentsEndpoint.forAccount.mockImplementation(() => mockPaymentsEndpoint);
    mockPaymentsEndpoint.order.mockImplementation(() => mockPaymentsEndpoint);
    mockPaymentsEndpoint.limit.mockImplementation(() => mockPaymentsEndpoint);
    mockBuilder.addOperation.mockReturnValue(mockBuilder);
    mockBuilder.addMemo.mockReturnValue(mockBuilder);
    mockBuilder.setTimeout.mockReturnValue(mockBuilder);
    mockBuilder.build.mockReturnValue({ sign: jest.fn() });
  });

  test.each([[0, 0, 0], [0.0000001, 0, 0.0000001], [10, 0.25, 9.75]])(
    'fee split for %p XLM', async (amount, fee, farmer) => {
      expect(await payments.getPlatformFeeInfo(amount)).toMatchObject({ feeAmount: fee, farmerAmount: farmer });
    },
  );

  it('uses the deployed escrow get_config().fee_bps (cached) for parity', async () => {
    mockSimulateContractCall.mockResolvedValue({
      success: true,
      result: { returnValue: { fee_bps: 250 } },
    });
    expect(await payments.getPlatformFeeInfo(10)).toMatchObject({ feeBps: 250, feeAmount: 0.25 });
    expect(mockSimulateContractCall).toHaveBeenCalledWith('CESCROW', 'get_config');
    await payments.getPlatformFeeInfo(20);
    expect(mockSimulateContractCall).toHaveBeenCalledTimes(1); // cached
  });

  it('formats path-payment send_max to seven decimals', async () => {
    expect(payments.getPathPaymentSendMax(100, 0.5)).toBe(100.5);
    expect(payments.getPathPaymentSendMax(0, 5)).toBe(0);
    await payments.pathPayment({ senderSecret: 'S', sourceAssetCode: 'XLM',
      sendMax: 1.005, receiverPublicKey: 'GDEST', destAmount: 1 });
    expect(mockPaymentOp).toHaveBeenCalledWith(expect.objectContaining({ sendMax: '1.0050000' }));
    expect(mockSubmitTransaction).toHaveBeenCalled();
  });

  it('queries Horizon /paths/strict-receive with [sourceAsset] and selects the cheapest path', async () => {
    const hop = { asset_type: 'credit_alphanum4', asset_code: 'EURC', asset_issuer: 'GEURC' };
    mockStrictReceiveCall.mockResolvedValueOnce({
      records: [
        { source_amount: '12.5000000', path: [] },
        { source_amount: '11.2000000', path: [hop] },
      ],
    });

    const est = await payments.getPathPaymentEstimate({
      sourceAssetCode: 'USDC',
      sourceAssetIssuer: 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN',
      destAmount: 100,
    });

    expect(mockStrictReceivePaths).toHaveBeenCalledWith(
      [expect.any(Object)],
      'XLM',
      '100.0000000'
    );
    expect(est).toEqual({ sourceAmount: 11.2, path: [hop] });
  });

  it('throws code no_path when Horizon returns no strict-receive paths', async () => {
    mockStrictReceiveCall.mockResolvedValueOnce({ records: [] });

    await expect(
      payments.getPathPaymentEstimate({
        sourceAssetCode: 'USDC',
        sourceAssetIssuer: 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN',
        destAmount: 50,
      })
    ).rejects.toMatchObject({ code: 'no_path' });
  });

  it('passes intermediate path hops to pathPaymentStrictReceive', async () => {
    await payments.pathPayment({
      senderSecret: 'S',
      sourceAssetCode: 'USDC',
      sourceAssetIssuer: 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN',
      sendMax: 11.256,
      receiverPublicKey: 'GDEST',
      destAmount: 100,
      path: [{ asset_type: 'credit_alphanum4', asset_code: 'EURC', asset_issuer: 'GEURC' }],
      memo: 'Order#99',
    });

    expect(mockPaymentOp).toHaveBeenCalledWith(
      expect.objectContaining({
        sendMax: '11.2560000',
        destAmount: '100.0000000',
        destination: 'GDEST',
        path: [expect.any(Object)],
      })
    );
  });

  it('matches native-XLM payments by destination, amount, and exact text memo', async () => {
    mockPaymentsCall.mockResolvedValue({
      records: [
        {
          type: 'payment',
          asset_type: 'native',
          to: 'GFARMER',
          amount: '3.5000000',
          transaction_hash: 'tx-good',
        },
        {
          type: 'payment',
          asset_type: 'native',
          to: 'GFARMER',
          amount: '3.5000000',
          transaction_hash: 'tx-wrong-memo',
        },
        {
          type: 'payment',
          asset_type: 'credit_alphanum4',
          to: 'GFARMER',
          amount: '3.5000000',
          transaction_hash: 'tx-wrong-asset',
        },
      ],
    });
    mockTransactionCall.mockImplementation(async (hash) => ({
      successful: true,
      memo_type: 'text',
      memo: hash === 'tx-good' ? 'order:42' : 'order:other',
    }));

    const found = await payments.findIncomingPaymentsByMemo('GFARMER', [
      { memo: 'order:42', amount: 3.5 },
    ]);

    expect(found).toEqual(new Map([['order:42', 'tx-good']]));
    expect(mockPaymentsEndpoint.forAccount).toHaveBeenCalledWith('GFARMER');
    expect(mockTransactionCall).toHaveBeenCalledTimes(2);
  });
});
