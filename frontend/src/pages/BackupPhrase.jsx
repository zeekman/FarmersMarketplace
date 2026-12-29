import React from 'react';
import { Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { useAuth } from '../context/AuthContext';
import { SeedPhraseBackup } from './Settings';

/** Optional step after registration: back up the recovery phrase, or skip and be reminded later. */
export default function BackupPhrase() {
  const { t } = useTranslation();
  const { user } = useAuth();
  return (
    <div style={{ maxWidth: 640, margin: '0 auto', padding: 24 }}>
      <h1 style={{ fontSize: 24, color: 'var(--color-primary)' }}>{t('seedBackup.title')}</h1>
      <p style={{ fontSize: 14, color: 'var(--color-text-secondary)' }}>{t('seedBackup.intro')}</p>
      <SeedPhraseBackup />
      <Link to={user?.role === 'farmer' ? '/dashboard' : '/marketplace'} style={{ color: 'var(--color-primary)' }}>
        {t(user?.needsSeedBackup ? 'seedBackup.skip' : 'seedBackup.continue')}
      </Link>
    </div>
  );
}
