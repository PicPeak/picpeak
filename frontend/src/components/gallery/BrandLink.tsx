import React from 'react';

interface BrandLinkProps {
  // Already checked with safeWebsiteUrl; undefined renders the children bare.
  href?: string;
  className?: string;
  // aria-label, for a link whose content has no text (a logo with an empty alt).
  label?: string;
  children: React.ReactNode;
}

// Wraps the studio logo / name so it opens the studio website
// (branding_website_url) in a new tab. No website set: renders exactly what
// it wraps, so the gallery looks as it did before.
export const BrandLink: React.FC<BrandLinkProps> = ({ href, className, label, children }) =>
  href ? (
    <a
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      aria-label={label}
      className={`gallery-brand-link ${className || ''}`.trim()}
    >
      {children}
    </a>
  ) : (
    <>{children}</>
  );
