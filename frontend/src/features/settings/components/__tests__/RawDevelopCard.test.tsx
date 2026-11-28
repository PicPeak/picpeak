/**
 * The studio-wide setting that develops new RAW uploads (issue 2619): it
 * lives in the settings, shown while the photo editor is switched on.
 */
import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

const { service, flag } = vi.hoisted(() => ({ service: { settings: vi.fn(), saveSettings: vi.fn() }, flag: { on: true } }));
vi.mock('../../../../services/photoEditor.service', () => ({ photoEditorService: service }));
vi.mock('../../../../contexts/FeatureFlagsContext', () => ({ useFeatureEnabled: () => flag.on }));
vi.mock('react-toastify', () => ({ toast: { error: vi.fn() } }));
vi.mock('react-i18next', async () => ({
  ...(await vi.importActual<typeof import('react-i18next')>('react-i18next')),
  useTranslation: () => ({ t: (_key: string, fallback?: string) => fallback ?? _key }),
}));

import { MemoryRouter } from 'react-router-dom';
import { RawDevelopCard, RawDevelopMovedCard } from '../RawDevelopCard';

beforeEach(() => {
  vi.clearAllMocks();
  flag.on = true;
  service.settings.mockResolvedValue({ auto_develop_raw: false });
});

describe('RawDevelopCard', () => {
  it('shows the setting and saves a change at once', async () => {
    service.saveSettings.mockResolvedValue({ auto_develop_raw: true });
    render(<RawDevelopCard canEdit />);
    const toggle = await screen.findByRole('switch', { name: /Develop new RAW uploads automatically/ });
    expect(toggle).toHaveAttribute('aria-checked', 'false');
    await userEvent.click(toggle);
    await waitFor(() => expect(service.saveSettings).toHaveBeenCalledWith({ auto_develop_raw: true }));
    await waitFor(() => expect(toggle).toHaveAttribute('aria-checked', 'true'));
  });

  it('is read-only without the right to change settings', async () => {
    render(<RawDevelopCard canEdit={false} />);
    expect(await screen.findByRole('switch', { name: /Develop new RAW uploads automatically/ })).toBeDisabled();
  });

  it('is not there while the photo editor is switched off, or when it cannot be read', async () => {
    flag.on = false;
    const { unmount } = render(<RawDevelopCard canEdit />);
    expect(service.settings).not.toHaveBeenCalled();
    expect(screen.queryByRole('switch')).toBeNull();
    unmount();
    flag.on = true;
    service.settings.mockRejectedValue(new Error('403'));
    render(<RawDevelopCard canEdit />);
    await waitFor(() => expect(service.settings).toHaveBeenCalled());
    expect(screen.queryByRole('switch')).toBeNull();
  });
});

describe('RawDevelopMovedCard', () => {
  it('points from Settings, Thumbnails to the editor\'s settings while the editor is on, and is gone while it is off', () => {
    const { unmount } = render(<MemoryRouter><RawDevelopMovedCard /></MemoryRouter>);
    expect(screen.getByRole('link', { name: 'Settings, Photo editor' })).toHaveAttribute('href', '/admin/settings?tab=editor#camera-raw');
    unmount();
    flag.on = false;
    render(<MemoryRouter><RawDevelopMovedCard /></MemoryRouter>);
    expect(screen.queryByText('Camera RAW')).toBeNull();
  });
});
