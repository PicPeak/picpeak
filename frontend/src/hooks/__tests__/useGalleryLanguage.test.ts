import { renderHook, act } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { useGalleryLanguage } from '../useGalleryLanguage';

const i18n = vi.hoisted(() => ({ changeLanguage: vi.fn() }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ i18n }) }));
const config = { mode: 'visitor', primary: 'ar', secondary: 'en', language: 'en' } as const;

afterEach(() => {
  sessionStorage.clear();
  vi.restoreAllMocks();
});

it('keeps explicit choices within one album and ignores translations removed later', () => {
  vi.spyOn(navigator, 'languages', 'get').mockReturnValue(['en-US']);
  const { result, rerender } = renderHook(({ slug, choices }) =>
    useGalleryLanguage(slug, config, choices, 'fr'),
  { initialProps: { slug: 'one', choices: ['ar', 'en'] } });
  expect(i18n.changeLanguage).toHaveBeenLastCalledWith('en');
  act(() => result.current('ar'));
  rerender({ slug: 'two', choices: ['ar', 'en'] });
  expect(i18n.changeLanguage).toHaveBeenLastCalledWith('en');
  rerender({ slug: 'one', choices: ['ar', 'en'] });
  expect(i18n.changeLanguage).toHaveBeenLastCalledWith('ar');
  rerender({ slug: 'one', choices: ['en'] });
  expect(i18n.changeLanguage).toHaveBeenLastCalledWith('en');
});

it('falls back to primary for visitors and bilingual albums, to guest default for single-language albums', () => {
  vi.spyOn(navigator, 'languages', 'get').mockReturnValue(['fr']);
  renderHook(() => useGalleryLanguage('one', config, ['ar', 'en'], 'fr'));
  expect(i18n.changeLanguage).toHaveBeenLastCalledWith('ar');
  renderHook(() => useGalleryLanguage('two', { ...config, mode: 'bilingual' }, ['ar', 'en'], 'fr'));
  expect(i18n.changeLanguage).toHaveBeenLastCalledWith('ar');
  renderHook(() => useGalleryLanguage('three', { ...config, mode: 'off' }, [], 'fr'));
  expect(i18n.changeLanguage).toHaveBeenLastCalledWith('fr');
});

it('waits for gallery data before choosing a direction', () => {
  vi.spyOn(navigator, 'languages', 'get').mockReturnValue(['en-US']);
  i18n.changeLanguage.mockClear();
  const { rerender } = renderHook((ready: boolean) =>
    useGalleryLanguage('one', config, ready ? ['en', 'ar'] : undefined, 'ar'),
  { initialProps: false });
  expect(i18n.changeLanguage).not.toHaveBeenCalled();
  rerender(true);
  expect(i18n.changeLanguage).toHaveBeenCalledExactlyOnceWith('en');
});
