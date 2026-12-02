import React, { useMemo } from 'react';
import DOMPurify from 'dompurify';
import { renderWelcomeMarkdown } from '../../utils/welcomeMarkdown';

// The renderer escapes everything and writes only these; the sanitiser is
// defence in depth on the way into the DOM.
const ALLOWED_TAGS = ['p', 'br', 'strong', 'em', 'a', 'ul', 'ol', 'li'];
const ALLOWED_ATTR = ['href', 'target', 'rel', 'start'];

type WelcomeMessageContentProps = Omit<React.HTMLAttributes<HTMLDivElement>, 'dangerouslySetInnerHTML' | 'children'> & {
  /** The welcome message as typed; empty renders nothing. */
  source?: string | null;
};

/**
 * The welcome message with its Markdown subset (issue 2701), the same in
 * every gallery layout and in the admin preview. Styled by `.welcome-markdown`
 * in index.css: centred block, list items left-aligned.
 */
export const WelcomeMessageContent: React.FC<WelcomeMessageContentProps> = ({ source, className = '', ...rest }) => {
  const html = useMemo(() => DOMPurify.sanitize(renderWelcomeMarkdown(source), {
    ALLOWED_TAGS,
    ALLOWED_ATTR,
    ALLOW_DATA_ATTR: false,
  }), [source]);
  if (!html) return null;
  return <div {...rest} className={`welcome-markdown ${className}`.trim()} dangerouslySetInnerHTML={{ __html: html }} />;
};
