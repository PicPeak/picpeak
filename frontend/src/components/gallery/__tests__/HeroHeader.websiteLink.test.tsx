/**
 * Studio website link on the cover: with branding_website_url set, the hero
 * logo and the studio name under it open the website in a new tab. Without
 * one the cover is unchanged: logo only, no link.
 */
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';

import { HeroHeader } from '../HeroHeader';
import type { Photo } from '../../../types';

const { t } = vi.hoisted(() => ({ t: (key: string) => key }));

vi.mock('../../../contexts/ThemeContext', () => ({
  useTheme: () => ({ theme: { gallerySettings: {} } }),
}));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t }),
}));
vi.mock('../../../hooks/useLocalizedDate', () => ({
  useLocalizedDate: () => ({ format: (d: Date) => d.toISOString() }),
}));
vi.mock('../../common', () => ({
  AuthenticatedImage: () => <img data-testid="hero" alt="" />,
}));
vi.mock('../HeroDivider', () => ({ HeroDivider: () => null }));

const photo = {
  id: 1,
  filename: 'IMG_1.jpg',
  url: '/api/gallery/x/photo/1',
  hero_url: '/api/gallery/x/hero/1',
  type: 'individual',
  size: 1,
  uploaded_at: '2026-01-01T00:00:00Z',
} as Photo;

const renderHero = (props: Partial<React.ComponentProps<typeof HeroHeader>>) =>
  render(<HeroHeader photos={[photo]} slug="x" eventLogo="/uploads/logos/logo.png" {...props} />);

afterEach(() => cleanup());

describe('HeroHeader studio website link', () => {
  it.each(['top', 'center', 'bottom'] as const)(
    'links the logo and the studio name under it with the logo at the %s',
    (heroLogoPosition) => {
      renderHero({ companyName: 'Studio Nord', websiteUrl: 'https://studio.example', heroLogoPosition });
      const link = screen.getByRole('link', { name: /Studio Nord/ });
      expect(link).toHaveAttribute('href', 'https://studio.example/');
      expect(link).toHaveAttribute('target', '_blank');
      expect(link).toHaveAttribute('rel', 'noopener noreferrer');
      expect(link.querySelector('img')).toHaveAttribute('alt', 'Studio Nord');
      expect(link).toHaveTextContent('Studio Nord');
    },
  );

  it('renders the logo bare, without the name, when no website is set', () => {
    const { container } = renderHero({ companyName: 'Studio Nord' });
    expect(screen.queryByRole('link')).toBeNull();
    expect(container.querySelector('.gallery-brand-name')).toBeNull();
    expect(screen.getByAltText('gallery.eventLogo')).toBeInTheDocument();
  });

  it('reads the studio name once: the logo alt names the link, the visible name is hidden from screen readers', () => {
    const { container } = renderHero({ companyName: 'Studio Nord', websiteUrl: 'https://studio.example' });
    expect(container.querySelector('.gallery-brand-name')).toHaveAttribute('aria-hidden', 'true');
  });

  it('links only the name over the default PicPeak logo (no logo uploaded)', () => {
    const { container } = renderHero({ eventLogo: undefined, companyName: 'Studio Nord', websiteUrl: 'https://studio.example' });
    const link = screen.getByRole('link', { name: 'Studio Nord' });
    expect(link.querySelector('img')).toBeNull();
    expect(container.querySelector('img[src="/picpeak-logo-transparent.png"]')?.closest('a')).toBeNull();
    expect(screen.getByAltText('gallery.eventLogo')).toBeInTheDocument();
  });

  it('never links a non-http website value', () => {
    renderHero({ companyName: 'Studio Nord', websiteUrl: 'javascript:alert(1)' });
    expect(screen.queryByRole('link')).toBeNull();
  });

  it('shows no logo and no link when the cover logo is switched off', () => {
    renderHero({ companyName: 'Studio Nord', websiteUrl: 'https://studio.example', heroLogoVisible: false });
    expect(screen.queryByRole('link')).toBeNull();
    expect(screen.queryByAltText('Studio Nord')).toBeNull();
  });
});
