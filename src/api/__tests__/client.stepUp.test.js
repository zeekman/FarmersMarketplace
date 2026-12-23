import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// Mock the shared StepUpModal module so the client can request a proof without
// rendering React. The client is expected to import `requestStepUpProof` from
// `../stepUp` (or equivalent) and to expose `StepUpCancelledError`.
const requestStepUpProof = vi.fn();
vi.mock('../stepUp', () => ({
  requestStepUpProof: (...args) => requestStepUpProof(...args),
  StepUpCancelledError: class StepUpCancelledError extends Error {
    constructor(message = 'Step-up cancelled') {
      super(message);
      this.name = 'StepUpCancelledError';
      this.code = 'STEP_UP_CANCELLED';
    }
  },
}));

import apiClient, { StepUpCancelledError } from '../client';

const STEP_UP_ERROR = {
  response: {
    status: 403,
    data: {
      code: 'STEP_UP_REQUIRED',
      error: 'step_up_required',
      message: 'Two-factor authentication required',
    },
  },
};

describe('api client 2FA step-up handling', () => {
  let originalAdapter;

  beforeEach(() => {
    requestStepUpProof.mockReset();
    originalAdapter = apiClient.defaults.adapter;
  });

  afterEach(() => {
    apiClient.defaults.adapter = originalAdapter;
  });

  it('opens the step-up challenge and retries the request once with the proof', async () => {
    const calls = [];
    apiClient.defaults.adapter = async (config) => {
      calls.push(config);
      if (calls.length === 1) {
        const err = new Error('step up required');
        err.response = STEP_UP_ERROR.response;
        err.config = config;
        err.isAxiosError = true;
        throw err;
      }
      return {
        data: { ok: true },
        status: 200,
        statusText: 'OK',
        headers: {},
        config,
      };
    };

    requestStepUpProof.mockResolvedValue({ code: '123456', method: 'totp' });

    const result = await apiClient.patch('/auth/me', { name: 'Ada' });

    expect(result.data).toEqual({ ok: true });
    expect(requestStepUpProof).toHaveBeenCalledTimes(1);
    expect(calls).toHaveLength(2);
    // The retried request must carry the step-up proof header.
    const retryHeaders = calls[1].headers || {};
    const headerValue =
      retryHeaders['X-Step-Up-Code'] ||
      retryHeaders['x-step-up-code'] ||
      retryHeaders['X-Step-Up-Token'] ||
      retryHeaders['x-step-up-token'];
    expect(headerValue).toBeTruthy();
  });

  it('rejects with StepUpCancelledError when the user cancels the challenge', async () => {
    apiClient.defaults.adapter = async (config) => {
      const err = new Error('step up required');
      err.response = STEP_UP_ERROR.response;
      err.config = config;
      err.isAxiosError = true;
      throw err;
    };

    requestStepUpProof.mockRejectedValue(new StepUpCancelledError());

    await expect(apiClient.delete('/auth/account')).rejects.toBeInstanceOf(
      StepUpCancelledError,
    );
  });

  it('surfaces the backend error when the step-up proof is rejected', async () => {
    let attempt = 0;
    apiClient.defaults.adapter = async (config) => {
      attempt += 1;
      const err = new Error('step up required');
      err.response =
        attempt === 1
          ? STEP_UP_ERROR.response
          : {
              status: 401,
              data: { code: 'STEP_UP_INVALID', message: 'Invalid code' },
            };
      err.config = config;
      err.isAxiosError = true;
      throw err;
    };

    requestStepUpProof.mockResolvedValue({ code: '000000', method: 'totp' });

    await expect(apiClient.post('/wallet/send', { amount: 1 })).rejects.toThrow(
      /Invalid code/,
    );
    expect(requestStepUpProof).toHaveBeenCalledTimes(1);
  });

  it('shares one modal and one proof across concurrent step-up requests', async () => {
    let resolveProof;
    requestStepUpProof.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveProof = resolve;
        }),
    );

    const seen = [];
    apiClient.defaults.adapter = async (config) => {
      const hasProof = Boolean(
        (config.headers &&
          (config.headers['X-Step-Up-Code'] ||
            config.headers['x-step-up-code'] ||
            config.headers['X-Step-Up-Token'] ||
            config.headers['x-step-up-token'])) ||
          config.stepUpProof,
      );
      if (!hasProof) {
        const err = new Error('step up required');
        err.response = STEP_UP_ERROR.response;
        err.config = config;
        err.isAxiosError = true;
        throw err;
      }
      seen.push(config.url);
      return {
        data: { ok: true },
        status: 200,
        statusText: 'OK',
        headers: {},
        config,
      };
    };

    const p1 = apiClient.patch('/auth/me', { name: 'Ada' });
    const p2 = apiClient.patch('/auth/password', { password: 'x' });

    // Allow both requests to hit the step-up error before resolving the proof.
    await Promise.resolve();
    await Promise.resolve();
    resolveProof({ code: '654321', method: 'totp' });

    const [r1, r2] = await Promise.all([p1, p2]);

    expect(r1.data).toEqual({ ok: true });
    expect(r2.data).toEqual({ ok: true });
    expect(requestStepUpProof).toHaveBeenCalledTimes(1);
    expect(seen).toEqual(expect.arrayContaining(['/auth/me', '/auth/password']));
  });
});
