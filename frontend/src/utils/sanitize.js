import DOMPurify from 'dompurify';

/**
 * Strict allow-list for user-generated content (#1920).
 * Basic formatting and links only — no scripts, styles, images, forms or
 * event handlers. Links are forced to open safely.
 */
export const ALLOWED_TAGS = ['b', 'strong', 'i', 'em', 'u', 'p', 'br', 'ul', 'ol', 'li', 'a', 'code', 'blockquote'];

export const ALLOWED_ATTR = ['href', 'title'];

const SAFE_URL = /^(?:https?:|mailto:|tel:|\/(?!\/)|#)/i;

let hooksInstalled = false;

function installHooks() {
  if (hooksInstalled) return;
  hooksInstalled = true;

  DOMPurify.addHook('afterSanitizeAttributes', (node) => {
    if (node.tagName === 'A') {
      const href = node.getAttribute('href') || '';
      if (!SAFE_URL.test(href.trim())) {
        node.removeAttribute('href');
      }
      node.setAttribute('target', '_blank');
      node.setAttribute('rel', 'noopener noreferrer nofollow');
    }
  });
}

/**
 * Sanitize untrusted HTML with DOMPurify using the strict allow-list.
 * Returns a string that is safe to pass to SafeHtml / dangerouslySetInnerHTML.
 */
export function sanitize(dirty) {
  if (dirty === null || dirty === undefined) return '';
  installHooks();
  return DOMPurify.sanitize(String(dirty), {
    ALLOWED_TAGS,
    ALLOWED_ATTR,
    ALLOW_DATA_ATTR: false,
    ALLOW_ARIA_ATTR: false,
    FORBID_TAGS: ['script', 'style', 'iframe', 'object', 'embed', 'form', 'input', 'svg', 'math'],
    FORBID_ATTR: ['style', 'srcset', 'onerror', 'onload', 'onclick'],
    KEEP_CONTENT: true,
  });
}

export default sanitize;
