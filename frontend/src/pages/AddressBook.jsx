import React, { useEffect, useState } from 'react';
import { z } from 'zod';
import { api } from '../api/client';
import { useAuth } from '../context/AuthContext';

import { getErrorMessage } from '../utils/errorMessages';
const s = {
  page: { maxWidth: 800, margin: '40px auto', padding: 24 },
  title: { fontSize: 24, fontWeight: 700, color: '#2d6a4f', marginBottom: 24 },
  card: { background: '#fff', borderRadius: 12, padding: 24, boxShadow: '0 1px 8px #0001', marginBottom: 24 },
  label: { display: 'block', fontSize: 13, marginBottom: 4, color: '#555' },
  input: { width: '100%', padding: '9px 12px', border: '1px solid #ddd', borderRadius: 8, fontSize: 14, marginBottom: 12, boxSizing: 'border-box' },
  btn: { background: '#2d6a4f', color: '#fff', border: 'none', borderRadius: 8, padding: '10px 20px', cursor: 'pointer', fontWeight: 600 },
  btnSm: { background: '#2d6a4f', color: '#fff', border: 'none', borderRadius: 6, padding: '6px 14px', cursor: 'pointer', fontWeight: 600, fontSize: 13 },
  btnDanger: { background: '#fee', color: '#c0392b', border: 'none', borderRadius: 6, padding: '6px 14px', cursor: 'pointer', fontWeight: 600, fontSize: 13 },
  btnSecondary: { background: '#f0f0f0', color: '#333', border: 'none', borderRadius: 6, padding: '6px 14px', cursor: 'pointer', fontWeight: 600, fontSize: 13 },
  msg: { padding: '10px 14px', borderRadius: 8, marginBottom: 12, fontSize: 14 },
  addressCard: { border: '1px solid #e0e0e0', borderRadius: 10, padding: 16, marginBottom: 12, position: 'relative' },
  defaultBadge: { position: 'absolute', top: 12, right: 12, background: '#2d6a4f', color: '#fff', padding: '3px 10px', borderRadius: 12, fontSize: 11, fontWeight: 700, letterSpacing: 0.3 },
  empty: { color: '#888', fontSize: 14, textAlign: 'center', padding: 24 },
  overlay: { position: 'fixed', inset: 0, background: '#0005', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 1000 },
  modal: { background: '#fff', borderRadius: 12, padding: 28, maxWidth: 480, width: '90%', boxShadow: '0 4px 24px #0003', maxHeight: '90vh', overflowY: 'auto' },
  modalTitle: { fontWeight: 700, fontSize: 17, marginBottom: 16, color: '#2d6a4f' },
};

const REGION_NAMES = new Intl.DisplayNames(undefined, { type: 'region' });
const COUNTRY_CODES = ['US', 'GB', 'KE', 'TZ', 'EG', 'NG', 'ZA', 'GH', 'IN', 'AU', 'CA', 'DE'];
const COUNTRY_OPTIONS = COUNTRY_CODES
  .map(code => ({ code, label: REGION_NAMES.of(code) }))
  .sort((a, b) => a.label.localeCompare(b.label));

// Countries missing from this map have no enforced postal-code format; the field stays optional.
const POSTAL_CODE_PATTERNS = {
  US: /^\d{5}(-\d{4})?$/,
  GB: /^[A-Z]{1,2}\d[A-Z\d]? ?\d[A-Z]{2}$/i,
  KE: /^\d{5}$/,
  TZ: /^\d{5}$/,
  EG: /^\d{5}$/,
  NG: /^\d{6}$/,
  ZA: /^\d{4}$/,
  IN: /^\d{6}$/,
  AU: /^\d{4}$/,
  CA: /^[A-Z]\d[A-Z] ?\d[A-Z]\d$/i,
  DE: /^\d{5}$/,
};

function postalCodeError(country, postalCode) {
  const code = postalCode.trim();
  const pattern = POSTAL_CODE_PATTERNS[country];
  return code && pattern && !pattern.test(code) ? 'Postal code is not valid for the selected country' : null;
}

// Countries whose addresses carry a state/region field.
const STATE_COUNTRIES = new Set(['US', 'CA', 'AU', 'IN']);
// Countries whose addresses carry a county field.
const COUNTY_COUNTRIES = new Set(['GB']);

export const addressSchema = z
  .object({
    label: z.string().trim().min(1, 'Label is required').max(50, 'Label is too long'),
    street: z.string().trim().min(1, 'Street address is required').max(200, 'Street address is too long'),
    city: z.string().trim().min(1, 'City is required').max(100, 'City is too long'),
    country: z.string().trim().min(1, 'Country is required'),
    state: z.string().trim().max(100, 'State/region is too long').optional().default(''),
    county: z.string().trim().max(100, 'County is too long').optional().default(''),
    postal_code: z.string().trim().max(20, 'Postal code is too long').optional().default(''),
    latitude: z.union([z.number(), z.null()]).optional().default(null),
    longitude: z.union([z.number(), z.null()]).optional().default(null),
    is_default: z.boolean().optional().default(false),
  })
  .superRefine((value, ctx) => {
    if (STATE_COUNTRIES.has(value.country) && !value.state) {
      ctx.addIssue({ code: 'custom', path: ['state'], message: 'State/region is required for this country' });
    }
    if (COUNTY_COUNTRIES.has(value.country) && !value.county) {
      ctx.addIssue({ code: 'custom', path: ['county'], message: 'County is required for this country' });
    }
    const postal = postalCodeError(value.country, value.postal_code || '');
    if (postal) ctx.addIssue({ code: 'custom', path: ['postal_code'], message: postal });
  });

export function validateAddress(form) {
  const result = addressSchema.safeParse(form);
  if (result.success) return { errors: {}, data: result.data };
  const errors = {};
  for (const issue of result.error.issues) {
    const key = issue.path[0] || 'form';
    if (!errors[key]) errors[key] = issue.message;
  }
  return { errors, data: null };
}

const EMPTY_FORM = {
  label: '',
  street: '',
  city: '',
  country: '',
  state: '',
  county: '',
  postal_code: '',
  latitude: null,
  longitude: null,
  is_default: false,
};

// Lazy-loaded Leaflet map pin picker (optional coordinates).
const MapPinPicker = React.lazy(() => import('../components/MapPinPicker'));

function AddressFormModal({ initial, onSave, onCancel, loading }) {
  const [form, setForm] = useState(initial || EMPTY_FORM);
  const [postalError, setPostalError] = useState(null);
  const isEdit = Boolean(initial);

  React.useEffect(() => {
    function onKey(e) { if (e.key === 'Escape') onCancel(); }
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [onCancel]);

  function handleSubmit(e) {
    e.preventDefault();
    const error = postalCodeError(form.country, form.postal_code);
    setPostalError(error);
    if (!error) onSave(form);
  }

  return (
    <div role="dialog" aria-modal="true" aria-labelledby="addr-modal-title" style={s.overlay}>
      <div style={s.modal}>
        <div id="addr-modal-title" style={s.modalTitle}>{isEdit ? 'Edit Address' : 'Add New Address'}</div>
        <form onSubmit={handleSubmit}>
          <label style={s.label} htmlFor="addr-label">Label (e.g., Home, Work)</label>
          <input
            id="addr-label"
            style={s.input}
            value={form.label}
            onChange={e => setForm({ ...form, label: e.target.value })}
            required
            maxLength={50}
            autoFocus
          />

          <label style={s.label} htmlFor="addr-street">Street Address</label>
          <input
            id="addr-street"
            style={s.input}
            value={form.street}
            onChange={e => setForm({ ...form, street: e.target.value })}
            required
            maxLength={200}
          />

          <label style={s.label} htmlFor="addr-city">City</label>
          <input
            id="addr-city"
            style={s.input}
            value={form.city}
            onChange={e => setForm({ ...form, city: e.target.value })}
            required
            maxLength={100}
          />

          <label style={s.label}>Country</label>
          <select
            style={s.input}
            value={form.country}
            onChange={e => setForm({ ...form, country: e.target.value })}
            required
          >
            <option value="">Select a country</option>
            {COUNTRY_OPTIONS.map(({ code, label }) => (
              <option key={code} value={code}>{label}</option>
            ))}
          </select>

          <label style={s.label} htmlFor="addr-postal">Postal Code (optional)</label>
          <input
            id="addr-postal"
            style={s.input}
            value={form.postal_code}
            onChange={e => { setForm({ ...form, postal_code: e.target.value }); setPostalError(null); }}
            maxLength={20}
            aria-invalid={Boolean(postalError)}
            aria-describedby={postalError ? 'addr-postal-error' : undefined}
          />
          {postalError && (
            <div id="addr-postal-error" role="alert" style={{ color: '#c0392b', fontSize: 13, marginTop: -8, marginBottom: 12 }}>
              {postalError}
            </div>
          )}

          <label style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 20, cursor: 'pointer' }}>
            <input
              type="checkbox"
              checked={form.is_default}
              onChange={e => setForm({ ...form, is_default: e.target.checked })}
            />
            <span style={{ fontSize: 14, color: '#555' }}>Set as default address</span>
          </label>

          <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
            <button type="button" style={s.btnSecondary} onClick={onCancel}>Cancel</button>
            <button type="submit" style={s.btn} disabled={loading}>
              {loading ? 'Saving...' : (isEdit ? 'Update Address' : 'Add Address')}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

function DeleteConfirmDialog({ onConfirm, onCancel }) {
  const cancelRef = React.useRef(null);

  React.useEffect(() => {
    cancelRef.current?.focus();
    function onKey(e) { if (e.key === 'Escape') onCancel(); }
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [onCancel]);

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="del-dialog-title"
      style={s.overlay}
    >
      <div style={{ background: '#fff', borderRadius: 12, padding: 28, maxWidth: 380, width: '90%', boxShadow: '0 4px 24px #0003' }}>
        <div id="del-dialog-title" style={{ fontWeight: 700, fontSize: 16, marginBottom: 10 }}>Delete Address</div>
        <p style={{ fontSize: 14, color: '#555', marginBottom: 20 }}>
          Are you sure you want to delete this address? This cannot be undone.
        </p>
        <div style={{ display: 'flex', gap: 10, justifyContent: 'flex-end' }}>
          <button ref={cancelRef} style={s.btnSecondary} onClick={onCancel}>Cancel</button>
          <button style={s.btnDanger} onClick={onConfirm}>Delete</button>
        </div>
      </div>
    </div>
  );
}

export default function AddressBook() {
  const { user } = useAuth();
  const [addresses, setAddresses] = useState([]);
  const [addressLimit, setAddressLimit] = useState(10);
  const [msg, setMsg] = useState(null);
  const [loading, setLoading] = useState(false);
  const [confirmDeleteId, setConfirmDeleteId] = useState(null);
  const [modalOpen, setModalOpen] = useState(false);
  const [editingAddress, setEditingAddress] = useState(null); // null = adding new

  async function load() {
    try {
      const res = await api.getAddresses();
      setAddresses(res.data ?? []);
      if (res.limit != null) setAddressLimit(res.limit);
    } catch { /* ignore */ }
  }

  useEffect(() => { load(); }, []);

  const atLimit = addresses.length >= addressLimit;

  function openAdd() {
    setEditingAddress(null);
    setModalOpen(true);
  }

  function openEdit(address) {
    setEditingAddress(address);
    setModalOpen(true);
  }

  function closeModal() {
    setModalOpen(false);
    setEditingAddress(null);
  }

  async function handleSave(form) {
    setMsg(null);
    setLoading(true);
    try {
      if (editingAddress) {
        await api.updateAddress(editingAddress.id, form);
        setMsg({ type: 'ok', text: 'Address updated' });
      } else {
        await api.createAddress(form);
        setMsg({ type: 'ok', text: 'Address added' });
      }
      closeModal();
      load();
    } catch (err) {
      if (err.code === 'address_limit_reached') {
        setMsg({
          type: 'err',
          text: `You've reached the ${addressLimit}-address limit. Delete an address you no longer need to add a new one.`,
        });
      } else {
        setMsg({ type: 'err', text: getErrorMessage(err) });
      }
    } finally {
      setLoading(false);
    }
  }

  async function confirmDelete() {
    const id = confirmDeleteId;
    setConfirmDeleteId(null);
    try {
      await api.deleteAddress(id);
      setMsg({ type: 'ok', text: 'Address deleted' });
      load();
    } catch (err) {
      setMsg({ type: 'err', text: getErrorMessage(err) });
    }
  }

  async function handleSetDefault(id) {
    // optimistic update
    setAddresses(prev => prev.map(a => ({ ...a, is_default: a.id === id ? 1 : 0 })));
    try {
      await api.setDefaultAddress(id);
      setMsg({ type: 'ok', text: 'Default address updated' });
    } catch (err) {
      setMsg({ type: 'err', text: getErrorMessage(err) });
      load(); // revert on error
    }
  }

  if (user?.role !== 'buyer') {
    return (
      <div style={s.page}>
        <div style={s.card}>
          <div style={s.empty}>Only buyers can manage delivery addresses.</div>
        </div>
      </div>
    );
  }

  return (
    <div style={s.page}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 24, flexWrap: 'wrap', gap: 12 }}>
        <div style={s.title}>📍 Address Book</div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
          <span
            style={{
              fontSize: 13,
              color: atLimit ? '#b42318' : '#666',
              fontWeight: atLimit ? 700 : 400,
              background: atLimit ? '#fee2e2' : '#f0f0f0',
              borderRadius: 12,
              padding: '4px 10px',
              whiteSpace: 'nowrap',
            }}
            aria-live="polite"
          >
            {addresses.length} of {addressLimit} addresses used
          </span>
          <button
            style={{
              ...s.btn,
              opacity: atLimit ? 0.5 : 1,
              cursor: atLimit ? 'not-allowed' : 'pointer',
            }}
            onClick={atLimit ? undefined : openAdd}
            disabled={atLimit}
            title={atLimit ? `Address limit of ${addressLimit} reached. Delete an address to add a new one.` : undefined}
            aria-disabled={atLimit}
          >
            + Add Address
          </button>
        </div>
      </div>

      {msg && (
        <div style={{ ...s.msg, background: msg.type === 'ok' ? '#d8f3dc' : '#fee', color: msg.type === 'ok' ? '#2d6a4f' : '#c0392b' }}>
          {msg.text}
        </div>
      )}

      <div style={s.card}>
        <h3 style={{ marginBottom: 16, color: '#333' }}>My Addresses ({addresses.length})</h3>
        {addresses.length === 0 ? (
          <div style={s.empty}>No addresses yet. Add your first delivery address.</div>
        ) : (
          addresses.map(addr => (
            <div key={addr.id} style={s.addressCard}>
              {addr.is_default ? <div style={s.defaultBadge}>Default</div> : null}
              <div style={{ fontWeight: 600, marginBottom: 4 }}>{addr.label}</div>
              <div style={{ fontSize: 14, color: '#555', marginBottom: 4 }}>
                {addr.street}, {addr.city}, {addr.country}
                {addr.postal_code ? ` ${addr.postal_code}` : ''}
              </div>
              <div style={{ display: 'flex', gap: 8, marginTop: 8 }}>
                <button style={s.btnSm} onClick={() => openEdit(addr)}>Edit</button>
                {!addr.is_default && (
                  <button style={s.btnSecondary} onClick={() => handleSetDefault(addr.id)}>Set Default</button>
                )}
                <button style={s.btnDanger} onClick={() => setConfirmDeleteId(addr.id)}>Delete</button>
              </div>
            </div>
          ))
        )}
      </div>

      {modalOpen && (
        <AddressFormModal
          initial={editingAddress ? {
            label: editingAddress.label,
            street: editingAddress.street,
            city: editingAddress.city,
            country: editingAddress.country,
            postal_code: editingAddress.postal_code || '',
            is_default: !!editingAddress.is_default,
          } : null}
          onSave={handleSave}
          onCancel={closeModal}
          loading={loading}
        />
      )}

      {confirmDeleteId && (
        <DeleteConfirmDialog
          onConfirm={confirmDelete}
          onCancel={() => setConfirmDeleteId(null)}
        />
      )}
    </div>
  );
}
