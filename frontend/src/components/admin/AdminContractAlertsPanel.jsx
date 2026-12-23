import React, { useCallback, useEffect, useState } from 'react';
import { api } from '../../api/client';
import { getErrorMessage } from '../../utils/errorMessages';

/**
 * AdminContractAlertsPanel — contract alerts (upgrade proposals, paused state,
 * TTL warnings, escrow discrepancies) with acknowledge actions (#1901).
 */
export default function AdminContractAlertsPanel() {
  const [alerts, setAlerts] = useState([]);
  const [filter, setFilter] = useState('false');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [busyId, setBusyId] = useState(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const res = await api.adminGetContractAlerts(filter === '' ? {} : { acknowledged: filter });
      setAlerts(res.data || res || []);
    } catch (e) {
      setError(getErrorMessage(e));
    } finally {
      setLoading(false);
    }
  }, [filter]);

  useEffect(() => { load(); }, [load]);

  async function acknowledge(id) {
    setBusyId(id);
    try {
      await api.adminAcknowledgeContractAlert(id);
      setAlerts((prev) => prev.map((a) => (a.id === id ? { ...a, acknowledged: true } : a)));
    } catch (e) {
      setError(getErrorMessage(e));
    } finally {
      setBusyId(null);
    }
  }

  return (
    <section className="admin-panel" aria-label="Contract alerts">
      <div style={{ display: 'flex', alignItems: 'center', gap: 12, marginBottom: 16 }}>
        <h3 style={{ margin: 0, color: 'var(--color-text-primary)' }}>Contract Alerts</h3>
        <select
          aria-label="Alert filter"
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
          style={{ padding: '6px 10px', borderRadius: 8, border: '1px solid var(--color-border)', fontSize: 13 }}
        >
          <option value="false">Unacknowledged</option>
          <option value="true">Acknowledged</option>
          <option value="">All</option>
        </select>
        <button type="button" onClick={load} disabled={loading} style={{ padding: '6px 12px', borderRadius: 8, border: '1px solid var(--color-border)', background: 'var(--color-bg-primary)', fontSize: 13, cursor: 'pointer' }}>
          {loading ? 'Loading…' : 'Refresh'}
        </button>
      </div>
      {error && <div role="alert" style={{ color: 'var(--color-danger)', fontSize: 13, marginBottom: 12 }}>{error}</div>}
      {!loading && alerts.length === 0 && (
        <div style={{ color: 'var(--color-text-muted)', fontSize: 13 }}>No contract alerts.</div>
      )}
      {alerts.length > 0 && (
        <div style={{ overflowX: 'auto' }}>
          <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 14 }}>
            <thead>
              <tr>
                <th style={{ textAlign: 'left', padding: '10px 12px', borderBottom: '2px solid var(--color-border-light)', color: 'var(--color-text-secondary)' }}>Type</th>
                <th style={{ textAlign: 'left', padding: '10px 12px', borderBottom: '2px solid var(--color-border-light)', color: 'var(--color-text-secondary)' }}>Severity</th>
                <th style={{ textAlign: 'left', padding: '10px 12px', borderBottom: '2px solid var(--color-border-light)', color: 'var(--color-text-secondary)' }}>Contract</th>
                <th style={{ textAlign: 'left', padding: '10px 12px', borderBottom: '2px solid var(--color-border-light)', color: 'var(--color-text-secondary)' }}>Message</th>
                <th style={{ textAlign: 'left', padding: '10px 12px', borderBottom: '2px solid var(--color-border-light)', color: 'var(--color-text-secondary)' }}>Action</th>
              </tr>
            </thead>
            <tbody>
              {alerts.map((a) => (
                <tr key={a.id}>
                  <td style={{ padding: '10px 12px', borderBottom: '1px solid var(--color-border-light)' }}>{a.alert_type}</td>
                  <td style={{ padding: '10px 12px', borderBottom: '1px solid var(--color-border-light)' }}>{a.severity}</td>
                  <td style={{ padding: '10px 12px', borderBottom: '1px solid var(--color-border-light)', fontFamily: 'monospace', fontSize: 12 }}>{a.contract_id}</td>
                  <td style={{ padding: '10px 12px', borderBottom: '1px solid var(--color-border-light)' }}>{a.message}</td>
                  <td style={{ padding: '10px 12px', borderBottom: '1px solid var(--color-border-light)' }}>
                    {a.acknowledged ? (
                      <span style={{ fontSize: 12, color: 'var(--color-text-muted)' }}>Acknowledged</span>
                    ) : (
                      <button
                        type="button"
                        onClick={() => acknowledge(a.id)}
                        disabled={busyId === a.id}
                        style={{ padding: '4px 12px', borderRadius: 6, border: '1px solid var(--color-border)', background: 'var(--color-bg-primary)', fontSize: 12, cursor: 'pointer' }}
                      >
                        {busyId === a.id ? 'Acknowledging…' : 'Acknowledge'}
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
