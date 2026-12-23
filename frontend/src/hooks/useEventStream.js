import { useEffect, useRef } from 'react';

// Shared SSE hook (#1899): one EventSource per stream URL per tab, shared by
// every consumer, with exponential-backoff reconnect, token renewal before
// expiry, and Page Visibility close/reopen after 5 minutes hidden.

export const INITIAL_BACKOFF_MS = 1000;
export const MAX_BACKOFF_MS = 30000;
export const HIDDEN_CLOSE_MS = 5 * 60 * 1000;
// Renew the stream token this long before it expires (tokens live ~60s).
export const TOKEN_RENEW_MS = 45 * 1000;

const streams = new Map(); // url -> stream state
let visibilityBound = false;

function parse(event) {
  try {
    return event?.data ? JSON.parse(event.data) : null;
  } catch {
    return event?.data ?? null;
  }
}

function createStream(url) {
  return {
    url,
    subscribers: new Set(),
    es: null,
    reconnectTimer: null,
    renewTimer: null,
    hiddenTimer: null,
    backoff: INITIAL_BACKOFF_MS,
    generation: 0,
    pausedForVisibility: false,
  };
}

function dispatch(stream, event) {
  const data = parse(event);
  stream.subscribers.forEach((fn) => {
    try {
      fn(data, event);
    } catch {
      /* a consumer must not break the stream */
    }
  });
}

function closeSource(stream) {
  stream.generation += 1;
  clearTimeout(stream.reconnectTimer);
  stream.reconnectTimer = null;
  clearInterval(stream.renewTimer);
  stream.renewTimer = null;
  if (stream.es) {
    stream.es.close();
    stream.es = null;
  }
}

function scheduleReconnect(stream, gen) {
  if (gen !== stream.generation || stream.subscribers.size === 0) return;
  const delay = stream.backoff;
  stream.backoff = Math.min(stream.backoff * 2, MAX_BACKOFF_MS);
  stream.reconnectTimer = setTimeout(() => {
    if (gen === stream.generation) connect(stream);
  }, delay);
}

async function connect(stream) {
  if (typeof EventSource === 'undefined' || stream.subscribers.size === 0 || stream.es || stream.pausedForVisibility) {
    return;
  }
  const gen = ++stream.generation;
  let target = '';
  try {
    target = typeof stream.url === 'function' ? await stream.url() : stream.url;
  } catch {
    /* retry below */
  }
  if (gen !== stream.generation || stream.subscribers.size === 0) return;
  if (!target) {
    scheduleReconnect(stream, gen);
    return;
  }
  const source = new EventSource(target);
  stream.es = source;
  source.onopen = () => {
    stream.backoff = INITIAL_BACKOFF_MS;
  };
  source.onmessage = (event) => dispatch(stream, event);
  source.onerror = () => {
    if (stream.es !== source) return;
    source.close();
    stream.es = null;
    clearInterval(stream.renewTimer);
    stream.renewTimer = null;
    scheduleReconnect(stream, gen);
  };
  // Renew the short-lived stream token before it expires by reconnecting.
  clearInterval(stream.renewTimer);
  stream.renewTimer = setInterval(() => {
    if (stream.es !== source) return;
    source.close();
    stream.es = null;
    connect(stream);
  }, TOKEN_RENEW_MS);
}

function handleVisibility() {
  if (typeof document === 'undefined') return;
  streams.forEach((stream) => {
    if (document.visibilityState === 'hidden') {
      clearTimeout(stream.hiddenTimer);
      stream.hiddenTimer = setTimeout(() => {
        stream.pausedForVisibility = true;
        closeSource(stream);
      }, HIDDEN_CLOSE_MS);
    } else {
      clearTimeout(stream.hiddenTimer);
      stream.hiddenTimer = null;
      if (stream.pausedForVisibility) {
        stream.pausedForVisibility = false;
        stream.backoff = INITIAL_BACKOFF_MS;
        connect(stream);
      }
    }
  });
}

function bindVisibility() {
  if (visibilityBound || typeof document === 'undefined') return;
  document.addEventListener('visibilitychange', handleVisibility);
  window.addEventListener('focus', handleVisibility);
  visibilityBound = true;
}

function unbindVisibility() {
  if (!visibilityBound) return;
  document.removeEventListener('visibilitychange', handleVisibility);
  window.removeEventListener('focus', handleVisibility);
  visibilityBound = false;
}

function subscribe(url, fn) {
  let stream = streams.get(url);
  if (!stream) {
    stream = createStream(url);
    streams.set(url, stream);
  }
  stream.subscribers.add(fn);
  bindVisibility();
  connect(stream);
  return () => {
    stream.subscribers.delete(fn);
    if (stream.subscribers.size === 0) {
      closeSource(stream);
      clearTimeout(stream.hiddenTimer);
      stream.hiddenTimer = null;
      stream.pausedForVisibility = false;
      stream.backoff = INITIAL_BACKOFF_MS;
      streams.delete(url);
      if (streams.size === 0) unbindVisibility();
    }
  };
}

/** Test helper: drop all shared state. */
export function __resetEventStreams() {
  streams.forEach((stream) => {
    closeSource(stream);
    clearTimeout(stream.hiddenTimer);
  });
  streams.clear();
  unbindVisibility();
}

/**
 * Subscribe to a shared SSE stream.
 * @param {string|(() => Promise<string>)} url stream URL, or an async factory
 *   that mints a fresh short-lived token for every (re)connect
 * @param {{ onMessage?: (data: any, event: MessageEvent) => void, enabled?: boolean }} options
 */
export function useEventStream(url, { onMessage, enabled = true } = {}) {
  const handlerRef = useRef(onMessage);
  handlerRef.current = onMessage;

  useEffect(() => {
    if (!enabled || !url) return undefined;
    return subscribe(url, (data, event) => handlerRef.current?.(data, event));
  }, [url, enabled]);
}

export default useEventStream;
