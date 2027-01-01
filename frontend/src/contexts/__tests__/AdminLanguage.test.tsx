import React from 'react';
import { act, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { api } from '../../config/api';
import i18n from '../../i18n/config';
import { AdminLanguage, useAdminLanguage } from '../AdminLanguage';

vi.mock('../../config/api', () => ({ api: { get: vi.fn(), put: vi.fn() } }));

function Picker() {
  const choose = useAdminLanguage();
  return <button onClick={() => choose('ar')}>Arabic</button>;
}

afterEach(() => {
  localStorage.clear();
  vi.clearAllMocks();
});

it('restores each user without copying a preference into the browser or the next account', async () => {
  localStorage.setItem('i18nextLng', 'fr');
  vi.mocked(api.get).mockResolvedValueOnce({ data: { language: 'ar' } })
    .mockResolvedValueOnce({ data: { language: 'en' } })
    .mockResolvedValueOnce({ data: { language: null } });
  const ui = (id: number) => <AdminLanguage userId={id}><Picker /></AdminLanguage>;
  const { rerender } = render(ui(1));
  await waitFor(() => expect(i18n.language).toBe('ar'));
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
  vi.mocked(api.get).mockResolvedValue({ data: { language: 'en' } });
  let finish!: () => void;
  vi.mocked(api.put).mockImplementationOnce(() => new Promise(resolve => {
    finish = () => resolve({ data: { language: 'ar' } });
  }));
  const { rerender } = render(<AdminLanguage userId={1}><Picker /></AdminLanguage>);
  await waitFor(() => expect(i18n.language).toBe('en'));
  screen.getByText('Arabic').click();
  rerender(<AdminLanguage userId={2}><Picker /></AdminLanguage>);
  await act(async () => finish());
  expect(i18n.language).toBe('en');
});
