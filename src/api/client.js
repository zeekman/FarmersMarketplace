import { getToken, clearToken } from './auth';

const API_BASE = import.meta.env.VITE_API_URL || '/api';

/**
 * Error thrown when the user cancels the 2FA step-up challenge.
 */
export class StepUpCancelledError extends Error {
  constructor(message = 'Step-up authentication cancelled') {
    super(message);
    this.name = 'StepUpCancelledError';
    this.code = 'STEP_UP_CANCELLED';
  }
}

/**
 * Error thrown when the step-up challenge fails (invalid code, etc.).
 */
export class StepUpError extends Error {
  constructor(message = 'Step-up authentication failed', status) {
    super(message);
    this.name = 'StepUpError';
    this.code = 'STEP_UP_FAILED';
    this.status = status;
  }
}

// Shared step-up state: one modal and one proof across concurrent requests.
let stepUpHandler = null;
let pendingStepUp = null;

/**
 * Register the UI handler that opens the StepUpModal.
 * The handler receives no arguments and must return a Promise that resolves
 * with the step-up proof (TOTP or recovery code) or rejects on cancel.
 */
export function setStepUpHandler(handler) {
  stepUpHandler = handler;
}

/**
 * Returns true if the given error payload indicates a step-up 2FA challenge.
 */
function isStepUpChallenge(status, data) {
  if (status !== 403 && status !== 401) return false;
  const code = data?.code || data?.error?.code || data?.error;
  return (
    code === 'step_up_required' ||
    code === 'STEP_UP_REQUIRED' ||
    code === 'stepUpRequired' ||
    data?.step_up === true ||
    data?.stepUp === true
  );
}

/**
 * Request a step-up proof from the user, sharing a single in-flight challenge
 * across concurrent callers.
 */
function requestStepUpProof() {
  if (pendingStepUp) return pendingStepUp;

  if (!stepUpHandler) {
    return Promise.reject(
      new StepUpError('No step-up handler registered')
    );
  }

  pendingStepUp = Promise.resolve()
    .then(() => stepUpHandler())
    .then(
      (proof) => {
        pendingStepUp = null;
        return proof;
      },
      (err) => {
        pendingStepUp = null;
        if (err instanceof StepUpCancelledError) throw err;
        throw new StepUpError(err?.message || 'Step-up authentication failed');
      }
    );

  return pendingStepUp;
}

async function parseResponse(res) {
  const contentType = res.headers.get('content-type') || '';
  if (contentType.includes('application/json')) {
    try {
      return await res.json();
    } catch {
      return null;
    }
  }
  return null;
}

async function doFetch(path, options, stepUpProof) {
  const headers = { ...(options.headers || {}) };
  const token = getToken();
  if (token) headers.Authorization = `Bearer ${token}`;

  if (stepUpProof) {
    headers['X-Step-Up-Proof'] = stepUpProof;
  }

  const res = await fetch(`${API_BASE}${path}`, {
    ...options,
    headers,
  });

  const data = await parseResponse(res);
  return { res, data };
}

/**
 * Core API request helper with automatic 2FA step-up handling.
 * On a step-up challenge, opens the shared StepUpModal, then retries the
 * original request once with the proof.
 */
export async function apiRequest(path, options = {}) {
  let { res, data } = await doFetch(path, options);

  if (isStepUpChallenge(res.status, data)) {
    const proof = await requestStepUpProof();
    ({ res, data } = await doFetch(path, options, proof));

    if (isStepUpChallenge(res.status, data)) {
      throw new StepUpError('Step-up authentication failed', res.status);
    }
  }

  if (!res.ok) {
    if (res.status === 401) {
      clearToken();
    }
    const message =
      data?.message || data?.error?.message || data?.error || `Request failed (${res.status})`;
    const error = new Error(message);
    error.status = res.status;
    error.data = data;
    throw error;
  }

  return data;
}

export const api = {
  get: (path, options) => apiRequest(path, { ...options, method: 'GET' }),
  post: (path, body, options) =>
    apiRequest(path, {
      ...options,
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(options?.headers || {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    }),
  patch: (path, body, options) =>
    apiRequest(path, {
      ...options,
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', ...(options?.headers || {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    }),
  put: (path, body, options) =>
    apiRequest(path, {
      ...options,
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', ...(options?.headers || {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    }),
  delete: (path, options) => apiRequest(path, { ...options, method: 'DELETE' }),
};

export default api;
