import type { PublicSiteBranding } from '../../../services/settings.service';

/**
 * The brand tokens the single-page landing page fills in, with the values
 * and fallbacks of the published page (backend publicSiteService
 * applyBrandTokens; a test keeps the two lists equal).
 */
export const PUBLIC_SITE_TOKENS = [
  'company_name',
  'company_tagline',
  'support_email',
  'brand_logo_url',
  'brand_primary_hex',
  'brand_accent_hex',
  'brand_background_hex',
  'brand_text_hex',
] as const;

type Token = typeof PUBLIC_SITE_TOKENS[number];

const escapeTokenValue = (value: string) => value
  .replace(/&/g, '&amp;')
  .replace(/</g, '&lt;')
  .replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;')
  .replace(/'/g, '&#039;');

const TOKEN_PATTERN = new RegExp(`\\{\\{\\s*(${PUBLIC_SITE_TOKENS.join('|')})\\s*\\}\\}`, 'gi');

/** Fill the tokens in already sanitised HTML, escaped as on the server. */
export function applyBrandTokens(html: string, branding: PublicSiteBranding | undefined): string {
  if (!html) return html;
  const tokens: Record<Token, string> = {
    company_name: branding?.companyName || '',
    company_tagline: branding?.companyTagline || '',
    support_email: branding?.supportEmail || '',
    brand_logo_url: branding?.logoUrl || '/picpeak-logo-transparent.png',
    brand_primary_hex: branding?.colors?.primary || '#2563eb',
    brand_accent_hex: branding?.colors?.accent || '#1d4ed8',
    brand_background_hex: branding?.colors?.background || '#f8fafc',
    brand_text_hex: branding?.colors?.text || '#0f172a',
  };
  return html.replace(TOKEN_PATTERN, (_, key: string) => escapeTokenValue(tokens[key.toLowerCase() as Token] || ''));
}
