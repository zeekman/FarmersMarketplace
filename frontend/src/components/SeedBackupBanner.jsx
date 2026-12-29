import React from 'react';
import { Link, useLocation } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { useAuth } from '../context/AuthContext';

const style = { background: '#fff8e1', borderBottom: '1px solid #f5a623', padding: '10px 16px', textAlign: 'center', fontSize: 14, color: '#6b4e00' };

/** Shown until the server records that the recovery phrase backup was confirmed (#1907). */
export default function SeedBackupBanner() {
  const { t } = useTranslation();
  const { user } = useAuth();
  const { pathname } = useLocation();
  if (!user?.needsSeedBackup || pathname === '/backup-phrase') return null;
  return (
    <div role="status" style={style}>
      {t('seedBackup.banner')}{' '}
      <Link to="/backup-phrase" style={{ color: '#2d6a4f', fontWeight: 700 }}>{t('seedBackup.bannerAction')}</Link>
    </div>
  );
}
