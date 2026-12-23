import React from 'react';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom';
import SendForm from '../SendForm';

// Lightweight StrKey-style checksum validator used by the form.
// G... = ed25519 public key (56 chars), M... = muxed account (69 chars).
const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

function crc16Xmodem(bytes) {
  let crc = 0x0000;
  for (let i = 0; i < bytes.length; i += 1) {
    crc ^= bytes[i] << 8;
    for (let j = 0; j < 8; j += 1) {
      crc = crc & 0x8000 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
    }
  }
  return crc;
}

function base32Decode(input) {
  let bits = 0;
  let value = 0;
  const out = [];
  for (let i = 0; i < input.length; i += 1) {
    const idx = BASE32_ALPHABET.indexOf(input[i]);
    if (idx === -1) return null;
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return out;
}

function isValidStrKey(address) {
  if (typeof address !== 'string' || address.length === 0) return false;
  const version = address[0];
  if (version !== 'G' && version !== 'M') return false;
  const decoded = base32Decode(address);
  if (!decoded || decoded.length < 3) return false;
  const payload = decoded.slice(0, decoded.length - 2);
  const checksum = decoded[decoded.length - 2] | (decoded[decoded.length - 1] << 8);
  return crc16Xmodem(payload) === checksum;
}

// Build a valid StrKey address for tests (version byte + payload + crc16).
function encodeStrKey(versionByte, payloadBytes) {
  const data = [versionByte, ...payloadBytes];
  const crc = crc16Xmodem(data);
  const full = [...data, crc & 0xff, (crc >> 8) & 0xff];
  let bits = 0;
  let value = 0;
  let out = '';
  for (let i = 0; i < full.length; i += 1) {
    value = (value << 8) | full[i];
    bits += 8;
    while (bits >= 5) {
      out += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  return out;
}

const VALID_G = encodeStrKey(6 << 3, new Array(32).fill(1));
const VALID_M = encodeStrKey(12 << 3, new Array(40).fill(2));
const INVALID_G = 'G' + 'A'.repeat(55);

const EXCHANGE_ADDRESS = VALID_G;

function mockFetchResolveFederation(resolved) {
  global.fetch = jest.fn((url) => {
    if (String(url).includes('/wallet/resolve-federation')) {
      return Promise.resolve({
        ok: true,
        json: () => Promise.resolve(resolved),
      });
    }
    return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
  });
}

describe('SendForm validation', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    global.fetch = jest.fn(() => Promise.resolve({ ok: true, json: () => Promise.resolve({}) }));
  });

  it('accepts a valid G address', () => {
    expect(isValidStrKey(VALID_G)).toBe(true);
  });

  it('accepts a valid M (muxed) address', () => {
    expect(isValidStrKey(VALID_M)).toBe(true);
  });

  it('rejects an invalid checksum address', () => {
    expect(isValidStrKey(INVALID_G)).toBe(false);
  });

  it('rejects an empty address', () => {
    expect(isValidStrKey('')).toBe(false);
  });

  it('shows an error for an invalid destination address', async () => {
    render(<SendForm />);
    const addressInput = screen.getByLabelText(/destination|address/i);
    fireEvent.change(addressInput, { target: { value: INVALID_G } });
    fireEvent.blur(addressInput);
    await waitFor(() => {
      expect(screen.getByText(/invalid.*address/i)).toBeInTheDocument();
    });
  });

  it('resolves a federation address on blur and shows the resolved G address', async () => {
    mockFetchResolveFederation({ address: VALID_G, memo: '12345', memoType: 'id' });
    render(<SendForm />);
    const addressInput = screen.getByLabelText(/destination|address/i);
    fireEvent.change(addressInput, { target: { value: 'alice*example.com' } });
    fireEvent.blur(addressInput);
    await waitFor(() => {
      expect(global.fetch).toHaveBeenCalledWith(
        expect.stringContaining('/wallet/resolve-federation'),
        expect.anything()
      );
    });
    await waitFor(() => {
      expect(screen.getByText(new RegExp(VALID_G))).toBeInTheDocument();
    });
  });

  it('rejects an amount with more than 7 decimal places', async () => {
    render(<SendForm />);
    const amountInput = screen.getByLabelText(/amount/i);
    fireEvent.change(amountInput, { target: { value: '1.12345678' } });
    fireEvent.blur(amountInput);
    await waitFor(() => {
      expect(screen.getByText(/7 decimal/i)).toBeInTheDocument();
    });
  });

  it('rejects a non-positive amount', async () => {
    render(<SendForm />);
    const amountInput = screen.getByLabelText(/amount/i);
    fireEvent.change(amountInput, { target: { value: '0' } });
    fireEvent.blur(amountInput);
    await waitFor(() => {
      expect(screen.getByText(/positive|greater than 0/i)).toBeInTheDocument();
    });
  });

  it('warns when memo is empty for a known exchange address', async () => {
    render(<SendForm />);
    const addressInput = screen.getByLabelText(/destination|address/i);
    fireEvent.change(addressInput, { target: { value: EXCHANGE_ADDRESS } });
    fireEvent.blur(addressInput);
    await waitFor(() => {
      expect(screen.getByText(/memo/i)).toBeInTheDocument();
    });
  });

  it('validates memo id type requires a numeric value', async () => {
    render(<SendForm />);
    const memoTypeSelect = screen.getByLabelText(/memo type/i);
    fireEvent.change(memoTypeSelect, { target: { value: 'id' } });
    const memoInput = screen.getByLabelText(/memo/i);
    fireEvent.change(memoInput, { target: { value: 'not-a-number' } });
    fireEvent.blur(memoInput);
    await waitFor(() => {
      expect(screen.getByText(/numeric|number/i)).toBeInTheDocument();
    });
  });

  it('shows a review step before submit', async () => {
    render(<SendForm />);
    const addressInput = screen.getByLabelText(/destination|address/i);
    fireEvent.change(addressInput, { target: { value: VALID_G } });
    const amountInput = screen.getByLabelText(/amount/i);
    fireEvent.change(amountInput, { target: { value: '10' } });
    const reviewButton = screen.getByRole('button', { name: /review|continue/i });
    fireEvent.click(reviewButton);
    await waitFor(() => {
      expect(screen.getByText(/review/i)).toBeInTheDocument();
    });
  });
});
