import React from 'react';
import { sanitize } from '../utils/sanitize';

/**
 * The single audited place in the app that renders untrusted HTML (#1920).
 * Everything else must render user text as plain text or go through this.
 */
export default function SafeHtml({ html, as: Tag = 'span', className, ...rest }) {
  const clean = sanitize(html);
  return (
    <Tag
      className={className}
      // eslint-disable-next-line react/no-danger -- audited exception: content is sanitized above
      dangerouslySetInnerHTML={{ __html: clean }}
      {...rest}
    />
  );
}
