import React, { useState, useEffect } from 'react';
import { useTranslation } from 'react-i18next';
import api from '../services/api';

const TwoFactorAuth = () => {
  const { t } = useTranslation();
  const [enabled, setEnabled] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [success, setSuccess] = useState('');

  useEffect(() => {
    const fetchStatus = async () => {
      try {
        const response = await api.get('/auth/2fa/status');
        setEnabled(response.data.enabled);
      } catch (err) {
        setError(t('twoFactorAuth.loadFailed'));
      } finally {
        setLoading(false);
      }
    };
    fetchStatus();
  }, [t]);

  const handleEnable = async () => {
    setError('');
    setSuccess('');
    try {
      await api.post('/auth/2fa/enable');
      setEnabled(true);
      setSuccess(t('twoFactorAuth.enabledSuccess'));
    } catch (err) {
      setError(t('twoFactorAuth.enableFailed'));
    }
  };

  const handleDisable = async () => {
    setError('');
    setSuccess('');
    try {
      await api.post('/auth/2fa/disable');
      setEnabled(false);
      setSuccess(t('twoFactorAuth.disabledSuccess'));
    } catch (err) {
      setError(t('twoFactorAuth.disableFailed'));
    }
  };

  if (loading) {
    return <div className="two-factor-auth">{t('common.loading')}</div>;
  }

  return (
    <div className="two-factor-auth">
      <h2>{t('twoFactorAuth.title')}</h2>
      {error && <p className="error">{error}</p>}
      {success && <p className="success">{success}</p>}
      {enabled ? (
        <div>
          <p>{t('twoFactorAuth.statusEnabled')}</p>
          <button onClick={handleDisable}>{t('twoFactorAuth.disableButton')}</button>
        </div>
      ) : (
        <div>
          <p>{t('twoFactorAuth.statusDisabled')}</p>
          <p className="warning">{t('twoFactorAuth.disabledWarning')}</p>
          <button onClick={handleEnable}>{t('twoFactorAuth.enableButton')}</button>
        </div>
      )}
    </div>
  );
};

export default TwoFactorAuth;
