import React from 'react';
import { render, screen, fireEvent, act } from '@testing-library/react';
import CheckoutReviewModal from '../CheckoutReviewModal';

jest.mock('../../hooks/useCheckout', () => ({
  useCheckout: jest.fn(),
}));

const { useCheckout } = require('../../hooks/useCheckout');

const basePreview = {
  subtotal: '100.0000000',
  tier_discount: '10.0000000',
  bundle_discount: '0.0000000',
  coupon_discount: '5.0000000',
  platform_fee: '2.0000000',
  stellar_network_fee: '0.0000100',
  total: '87.0000100',
  auto_release_days: 7,
  is_testnet: false,
};

const baseHook = {
  preview: basePreview,
  previewLoading: false,
  previewStale: false,
  fiatRate: 0.12,
  fiatCurrency: 'USD',
  pathEstimate: null,
  quoteSecondsLeft: 30,
  onConfirm: jest.fn(),
  onClose: jest.fn(),
};

describe('CheckoutReviewModal', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    useCheckout.mockReturnValue({ ...baseHook });
  });

  it('renders itemised fee line items in XLM with approximate fiat value', () => {
    render(<CheckoutReviewModal open />);

    expect(screen.getByText(/subtotal/i)).toBeInTheDocument();
    expect(screen.getByText(/100\.0000000 XLM/)).toBeInTheDocument();
    expect(screen.getByText(/tier discount/i)).toBeInTheDocument();
    expect(screen.getByText(/coupon/i)).toBeInTheDocument();
    expect(screen.getByText(/platform fee/i)).toBeInTheDocument();
    expect(screen.getByText(/stellar network fee/i)).toBeInTheDocument();
    expect(screen.getByText(/87\.0000100 XLM/)).toBeInTheDocument();
    // approximate fiat value from /api/rates
    expect(screen.getByText(/\$10\.44/)).toBeInTheDocument();
  });

  it('spells out escrow release terms using auto_release_days', () => {
    render(<CheckoutReviewModal open />);
    expect(
      screen.getByText(
        /Funds are held until you confirm delivery or 7 days pass \(auto-release\)/i
      )
    ).toBeInTheDocument();
  });

  it('shows testnet disclaimer banner for testnet orders', () => {
    useCheckout.mockReturnValue({
      ...baseHook,
      preview: { ...basePreview, is_testnet: true },
    });
    render(<CheckoutReviewModal open />);
    expect(screen.getByText(/Testnet — no real funds/i)).toBeInTheDocument();
  });

  it('shows send amount, max-send-with-slippage and countdown for non-XLM asset', () => {
    useCheckout.mockReturnValue({
      ...baseHook,
      pathEstimate: {
        send_asset: 'USDC',
        send_amount: '87.0000100',
        max_send_amount: '88.3500100',
        slippage_bps: 150,
      },
      quoteSecondsLeft: 30,
    });
    render(<CheckoutReviewModal open />);

    expect(screen.getByText(/send amount/i)).toBeInTheDocument();
    expect(screen.getByText(/87\.0000100 USDC/)).toBeInTheDocument();
    expect(screen.getByText(/max send/i)).toBeInTheDocument();
    expect(screen.getByText(/88\.3500100 USDC/)).toBeInTheDocument();
    expect(screen.getByText(/30s/)).toBeInTheDocument();
  });

  it('disables confirm button while preview is loading', () => {
    useCheckout.mockReturnValue({ ...baseHook, previewLoading: true });
    render(<CheckoutReviewModal open />);
    expect(screen.getByRole('button', { name: /confirm/i })).toBeDisabled();
  });

  it('disables confirm button while quote is stale', () => {
    useCheckout.mockReturnValue({ ...baseHook, previewStale: true });
    render(<CheckoutReviewModal open />);
    expect(screen.getByRole('button', { name: /confirm/i })).toBeDisabled();
  });

  it('re-quotes automatically when the 30-second countdown expires', () => {
    jest.useFakeTimers();
    const onRequote = jest.fn();
    useCheckout.mockReturnValue({
      ...baseHook,
      pathEstimate: {
        send_asset: 'USDC',
        send_amount: '87.0000100',
        max_send_amount: '88.3500100',
        slippage_bps: 150,
      },
      quoteSecondsLeft: 1,
      onRequote,
    });
    render(<CheckoutReviewModal open />);

    act(() => {
      jest.advanceTimersByTime(1000);
    });

    expect(onRequote).toHaveBeenCalled();
    jest.useRealTimers();
  });

  it('calls onConfirm when confirm is clicked with fresh preview', () => {
    const onConfirm = jest.fn();
    useCheckout.mockReturnValue({ ...baseHook, onConfirm });
    render(<CheckoutReviewModal open />);

    fireEvent.click(screen.getByRole('button', { name: /confirm/i }));
    expect(onConfirm).toHaveBeenCalled();
  });
});
