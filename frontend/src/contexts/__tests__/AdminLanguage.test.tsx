import React from 'react';
import { act, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { api } from '../../config/api';
import i18n, { syncLanguageScope } from '../../i18n/config';
import { AdminLanguage, useAdminLanguage } from '../AdminLanguage';

vi.mock('../../config/api', () => ({ api: { get: vi.fn(), put: vi.fn() } }));

function Picker() {
  const choose = useAdminLanguage();
  return <><button onClick={() => choose('ar')}>Arabic</button><button onClick={() => choose('de')}>German</button></>;
}

afterEach(() => {
  localStorage.clear();
  syncLanguageScope(window.location.pathname);
  vi.clearAllMocks();
});

it('restores each user without copying a preference into the browser or the next account', async () => {
  syncLanguageScope('/admin/events');
  localStorage.setItem('i18nextLng', 'fr');
  const ui = (id: number) => <AdminLanguage userId={id} preferredLanguage={['ar', 'en', null][id - 1]}><Picker /></AdminLanguage>;
  const { rerender } = render(ui(1));
  expect(i18n.language).toBe('ar');
  expect(api.get).not.toHaveBeenCalled();
  expect(document.documentElement.dir).toBe('rtl');
  rerender(ui(2));
  await waitFor(() => expect(i18n.language).toBe('en'));
  expect(document.documentElement.dir).toBe('ltr');
  rerender(ui(3));
  await waitFor(() => expect(i18n.language).toBe('fr'));
  expect(api.put).not.toHaveBeenCalled();
  expect(localStorage.getItem('i18nextLng')).toBe('fr');
});

it('ignores a late save after switching accounts', async () => {
  let finish!: () => void;
  vi.mocked(api.put).mockImplementationOnce(() => new Promise(resolve => {
    finish = () => resolve({ data: { language: 'ar' } });
  }));
  const { rerender } = render(<AdminLanguage userId={1} preferredLanguage="en"><Picker /></AdminLanguage>);
  await waitFor(() => expect(i18n.language).toBe('en'));
  screen.getByText('Arabic').click();
  rerender(<AdminLanguage userId={2} preferredLanguage="en"><Picker /></AdminLanguage>);
  await act(async () => finish());
  expect(i18n.language).toBe('en');
});

it('saves the latest pick after a pending request', async () => {
  let finish!: () => void;
  vi.mocked(api.put).mockImplementationOnce(() => new Promise(resolve => {
    finish = () => resolve({ data: { language: 'ar' } });
  }));
  render(<AdminLanguage userId={1} preferredLanguage="en"><Picker /></AdminLanguage>);
  screen.getByText('Arabic').click();
  screen.getByText('German').click();
  expect(api.put).toHaveBeenCalledTimes(1);
  await act(async () => finish());
  expect(api.put).toHaveBeenLastCalledWith('/admin/users/me/language', { language: 'de' });
  expect(i18n.language).toBe('de');
});
