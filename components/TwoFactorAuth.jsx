import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import api from '../services/api';
import ConfirmDialog from './ConfirmDialog';
import { useToast } from '../hooks/useToast';

export default function TwoFactorAuth({ enabled, onStatusChange }) {
  const { t } = useTranslation();
  const { showToast } = useToast();
  const [isDisableDialogOpen, setIsDisableDialogOpen] = useState(false);
  const [code, setCode] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [isSubmitting, setIsSubmitting] = useState(false);

  const openDisableDialog = () => {
    setCode('');
    setPassword('');
    setError('');
    setIsDisableDialogOpen(true);
  };

  const closeDisableDialog = () => {
    if (isSubmitting) return;
    setIsDisableDialogOpen(false);
  };

  const handleDisable2FA = async () => {
    setError('');
    setIsSubmitting(true);
    try {
      await api.disable2FA({ code: code.trim(), password });
      const status = await api.get2FAStatus();
      onStatusChange?.(status);
      setIsDisableDialogOpen(false);
      showToast(t('twoFactor.disableSuccessEmailSent'), 'success');
    } catch (err) {
      const errorCode = err?.response?.data?.error || err?.code;
      if (errorCode === 'invalid_2fa_code') {
        setError(t('twoFactor.invalidCode'));
      } else if (errorCode === 'invalid_password') {
        setError(t('twoFactor.invalidPassword'));
      } else {
        setError(err?.response?.data?.message || t('twoFactor.disableError'));
      }
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <div className="two-factor-auth">
      <h2>{t('twoFactor.title')}</h2>
      <p>{enabled ? t('twoFactor.enabledDescription') : t('twoFactor.disabledDescription')}</p>
      {enabled && (
        <button type="button" onClick={openDisableDialog}>
          {t('twoFactor.disableButton')}
        </button>
      )}

      <ConfirmDialog
        isOpen={isDisableDialogOpen}
        title={t('twoFactor.disableConfirmTitle')}
        message={t('twoFactor.disableConfirmMessage')}
        confirmLabel={t('twoFactor.disableConfirmButton')}
        cancelLabel={t('common.cancel')}
        onConfirm={handleDisable2FA}
        onCancel={closeDisableDialog}
        isLoading={isSubmitting}
      >
        <div className="two-factor-disable-form">
          <label htmlFor="two-factor-disable-code">
            {t('twoFactor.codeLabel')}
          </label>
          <input
            id="two-factor-disable-code"
            type="text"
            inputMode="numeric"
            autoComplete="one-time-code"
            value={code}
            onChange={(e) => setCode(e.target.value)}
            placeholder={t('twoFactor.codePlaceholder')}
            disabled={isSubmitting}
          />
          <label htmlFor="two-factor-disable-password">
            {t('twoFactor.passwordLabel')}
          </label>
          <input
            id="two-factor-disable-password"
            type="password"
            autoComplete="current-password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            placeholder={t('twoFactor.passwordPlaceholder')}
            disabled={isSubmitting}
          />
          {error && (
            <p className="error" role="alert">
              {error}
            </p>
          )}
        </div>
      </ConfirmDialog>
    </div>
  );
}
