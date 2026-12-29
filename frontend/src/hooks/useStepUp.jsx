import React, { useCallback, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { useConfirm } from './useConfirm';

/**
 * Runs actions the backend may guard with a step-up 2FA challenge.
 *
 *   const { withStepUp, stepUpDialog } = useStepUp();
 *   await withStepUp((code) => api.revokeSession(id, code));
 *
 * The action is tried without a code first; the prompt only appears when the
 * backend asks for one. Resolves undefined if the user cancels the prompt.
 */
export function useStepUp() {
  const { t } = useTranslation();
  const { confirm, confirmDialog } = useConfirm();
  const codeRef = useRef('');

  const withStepUp = useCallback(async (action) => {
    let code;
    for (;;) {
      try {
        return await action(code);
      } catch (e) {
        if (e.code !== 'step_up_required' && e.code !== 'invalid_step_up') throw e;
        codeRef.current = '';
        const ok = await confirm({
          title: t('stepUp.title'),
          confirmLabel: t('stepUp.verify'),
          cancelLabel: t('settings.cancel'),
          children: (
            <label>
              {t(e.code === 'invalid_step_up' ? 'stepUp.invalid' : 'stepUp.prompt')}
              <input
                type="text"
                autoComplete="one-time-code"
                onChange={(ev) => { codeRef.current = ev.target.value.trim(); }}
                style={{ display: 'block', width: '100%', padding: 10, marginTop: 8, border: '1px solid #ccc', borderRadius: 8, fontSize: 16, boxSizing: 'border-box' }}
              />
            </label>
          ),
        });
        if (!ok) return undefined;
        code = codeRef.current;
      }
    }
  }, [confirm, t]);

  return { withStepUp, stepUpDialog: confirmDialog };
}

export default useStepUp;
