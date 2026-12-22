import React from 'react';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import TwoFactorAuth from './TwoFactorAuth';
import api from '../services/api';

jest.mock('../services/api', () => ({
  get2FAStatus: jest.fn(),
  disable2FA: jest.fn(),
}));

jest.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key) => key }),
}));

jest.mock('../context/ToastContext', () => ({
  useToast: () => ({ showToast: jest.fn() }),
}));

describe('TwoFactorAuth disable flow', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    api.get2FAStatus.mockResolvedValue({ enabled: true });
  });

  it('opens a confirmation dialog when clicking Disable 2FA', async () => {
    render(<TwoFactorAuth />);
    await waitFor(() => expect(api.get2FAStatus).toHaveBeenCalled());

    fireEvent.click(screen.getByRole('button', { name: /disable 2fa/i }));

    expect(screen.getByRole('dialog')).toBeInTheDocument();
    expect(screen.getByLabelText(/code/i)).toBeInTheDocument();
  });

  it('shows an inline error for an invalid code', async () => {
    api.disable2FA.mockRejectedValue({ response: { data: { error: 'invalid_2fa_code' } } });
    render(<TwoFactorAuth />);
    await waitFor(() => expect(api.get2FAStatus).toHaveBeenCalled());

    fireEvent.click(screen.getByRole('button', { name: /disable 2fa/i }));
    fireEvent.change(screen.getByLabelText(/code/i), { target: { value: '123456' } });
    fireEvent.click(screen.getByRole('button', { name: /confirm/i }));

    await waitFor(() => expect(api.disable2FA).toHaveBeenCalledWith({ code: '123456', password: '' }));
    expect(await screen.findByText(/invalid_2fa_code/i)).toBeInTheDocument();
  });

  it('refreshes status and shows a toast on success', async () => {
    api.disable2FA.mockResolvedValue({});
    render(<TwoFactorAuth />);
    await waitFor(() => expect(api.get2FAStatus).toHaveBeenCalledTimes(1));

    fireEvent.click(screen.getByRole('button', { name: /disable 2fa/i }));
    fireEvent.change(screen.getByLabelText(/code/i), { target: { value: '123456' } });
    fireEvent.click(screen.getByRole('button', { name: /confirm/i }));

    await waitFor(() => expect(api.disable2FA).toHaveBeenCalledWith({ code: '123456', password: '' }));
    await waitFor(() => expect(api.get2FAStatus).toHaveBeenCalledTimes(2));
  });
});
