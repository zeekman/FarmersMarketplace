import React, { createContext, useContext, useEffect, useState } from 'react';
import { api } from '../api/client';

const NetworkContext = createContext({
  network: null,
  expectedNetwork: null,
  mismatch: false,
  isMainnet: false,
  networkChanged: false,
  explorerUrl: (type, id) => `https://stellar.expert/explorer/testnet/${type}/${id}`,
});

const BUILD_NETWORK = (import.meta.env && import.meta.env.VITE_STELLAR_NETWORK) || null;

function normalize(value) {
  return typeof value === 'string' ? value.trim().toLowerCase() : null;
}

/** stellar.expert path segment for a given app network. */
export function explorerNetworkPath(network) {
  const n = normalize(network);
  if (n === 'mainnet' || n === 'public') return 'public';
  if (n === 'futurenet') return 'futurenet';
  return 'testnet';
}

/** Single source of truth for explorer links: explorerUrl('tx', hash). */
export function buildExplorerUrl(network, type, id) {
  return `https://stellar.expert/explorer/${explorerNetworkPath(network)}/${type}/${encodeURIComponent(id)}`;
}

export function NetworkProvider({ children }) {
  const [network, setNetwork] = useState(null);
  const [expectedNetwork] = useState(() => normalize(BUILD_NETWORK));
  const [mismatch, setMismatch] = useState(false);
  const [networkChanged, setNetworkChanged] = useState(false);

  useEffect(() => {
    let cancelled = false;
    api.getNetwork()
      .then(res => {
        if (cancelled) return;
        const reported = normalize(res && res.network);
        setNetwork(prev => {
          // Backend network changed while this tab was open: force a reload with a notice.
          if (prev && reported && prev !== reported) {
            setNetworkChanged(true);
            try {
              window.sessionStorage.setItem('networkChangedNotice', `${prev} -> ${reported}`);
            } catch { /* storage unavailable */ }
            window.location.reload();
          }
          return reported;
        });
        if (expectedNetwork && reported && reported !== expectedNetwork) {
          setMismatch(true);
        }
      })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [expectedNetwork]);

  const explorerUrl = (type, id) => buildExplorerUrl(network, type, id);
  const isMainnet = network === 'mainnet';

  return (
    <NetworkContext.Provider value={{ network, expectedNetwork, mismatch, isMainnet, networkChanged, explorerUrl }}>
      {children}
    </NetworkContext.Provider>
  );
}

export function useNetwork() {
  return useContext(NetworkContext);
}
