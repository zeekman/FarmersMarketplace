import React from 'react';

const ENTITIES = { '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"' };
const URL_RE = /(https?:\/\/[^\s<>"]+)/gi;

/**
 * Message body as plain text with http(s) URLs linked. The server stores
 * sanitized text with HTML entities, which are decoded here for display only:
 * React still escapes every character, so no markup is ever rendered.
 */
export default function MessageText({ text, linkColor = 'inherit' }) {
  const plain = String(text ?? '').replace(/&(amp|lt|gt|quot);/g, (entity) => ENTITIES[entity]);
  // Splitting on a capture group puts the URLs at odd indexes.
  return plain.split(URL_RE).map((part, i) => {
    if (i % 2 === 0) return part;
    const href = part.replace(/[.,!?;:)\]]+$/, '');
    return (
      // eslint-disable-next-line react/no-array-index-key
      <React.Fragment key={i}>
        <a href={href} target="_blank" rel="noopener noreferrer nofollow" style={{ color: linkColor }}>{href}</a>
        {part.slice(href.length)}
      </React.Fragment>
    );
  });
}
