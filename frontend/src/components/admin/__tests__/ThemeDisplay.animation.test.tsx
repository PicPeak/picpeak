/**
 * The theme summary lists the photo animation only for the layout that plays
 * it: the grid. The editor offers the select there alone (issue 2617).
 */
import React from 'react';
import { describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';

import { ThemeDisplay } from '../ThemeDisplay';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

describe('ThemeDisplay photo animation', () => {
  const show = (galleryLayout: string) => render(
    <ThemeDisplay theme={{ galleryLayout, gallerySettings: { photoAnimation: 'scale' } } as never} />,
  );

  it('lists the animation for the grid', () => {
    show('grid');
    expect(screen.getByText('branding.animation.scale')).toBeInTheDocument();
  });

  it('leaves it out for the layouts that do not animate their photos', () => {
    for (const layout of ['masonry', 'mosaic', 'gallery-premium', 'gallery-story', 'gallery-folio']) {
      cleanup();
      show(layout);
      expect(screen.queryByText('branding.animation.scale')).toBeNull();
    }
  });
});
