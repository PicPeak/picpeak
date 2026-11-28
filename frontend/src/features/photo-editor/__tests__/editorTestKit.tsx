/**
 * Shared set-up of the photo editor's component tests (issue 2619): the
 * service, toasts, i18n and the renderer are mocked here, once. Import this
 * file before anything of the editor.
 */
import React from 'react';
import { render, screen, waitFor } from '@testing-library/react';
import { vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  service: {
    get: vi.fn(), baseImage: vi.fn(), developPreview: vi.fn(), save: vi.fn(), copyTo: vi.fn(), retry: vi.fn(),
    listPresets: vi.fn(), settings: vi.fn(), saveSettings: vi.fn(), createPreset: vi.fn(), deletePreset: vi.fn(), developRaw: vi.fn(),
  },
  toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() },
  // What the mocked renderer reports it drew: tests set the size.
  rendererView: { width: 600, height: 400 },
}));

export const { service, toast, rendererView } = mocks;

vi.mock('../../../services/photoEditor.service', () => ({ photoEditorService: mocks.service }));
vi.mock('react-toastify', () => ({ toast: mocks.toast }));
vi.mock('react-i18next', async () => ({
  ...(await vi.importActual<typeof import('react-i18next')>('react-i18next')),
  useTranslation: () => ({
    t: (key: string, fallback?: any) => {
      if (typeof fallback === 'string') return fallback;
      if (fallback?.defaultValue) return String(fallback.defaultValue).replace(/\{\{(\w+)\}\}/g, (_: string, name: string) => String(fallback[name]));
      return key;
    },
    i18n: { language: 'en' },
  }),
}));
vi.mock('../../../components/common', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../components/common')>()),
  useConfirm: () => async () => true,
}));
vi.mock('../../../components/admin/AdminAuthenticatedImage', () => ({ AdminAuthenticatedImage: () => null }));
vi.mock('../renderer', () => ({
  EditRenderer: class {
    backend = 'webgl2';
    width = 600;
    height = 400;
    linear = false;
    canvas = document.createElement('canvas');
    render() {
      const { width, height } = mocks.rendererView;
      return { width, height, crop: { left: 0, top: 0, width, height } };
    }
    toneStats() { return { p005: -8, p10: -6, p50: -3, p99: -0.5, p995: -0.2, mean: -3, clipped: 0 }; }
    dispose() {}
  },
}));

import PhotoEditor from '../PhotoEditor';

export const photos = [1, 2].map((id) => ({ id, filename: `p${id}.cr3`, media_type: 'image', mime_type: 'image/x-canon-cr3' })) as any;
export const state = (id: number, params: unknown = null) => ({
  photo_id: id, raw: true, source_version: 'abc', params, edit_rev: 0, edit_applied_rev: 0, width: 6000, height: 4000,
});

/** Call in beforeEach: clears the mocks and answers the editor's first requests. */
export function resetEditorMocks() {
  vi.clearAllMocks();
  rendererView.width = 600;
  rendererView.height = 400;
  (globalThis as any).createImageBitmap = vi.fn().mockResolvedValue({ width: 600, height: 400 });
  (globalThis as any).ResizeObserver = class { observe() {} disconnect() {} };
  service.get.mockImplementation(async (_e: number, id: number) => state(id));
  service.developPreview.mockResolvedValue({ width: 600, height: 400, data: new Uint16Array(600 * 400 * 3), exposureBias: 0 });
  service.listPresets.mockResolvedValue([]);
  service.settings.mockResolvedValue({ auto_develop_raw: false });
}

export const editorReady = () => waitFor(() => expect(screen.getByLabelText('Edited preview')).toHaveAttribute('data-backend', 'webgl2'));

export async function openEditor(props: Partial<React.ComponentProps<typeof PhotoEditor>> = {}) {
  const view = render(<PhotoEditor eventId={1} photos={photos} initialPhotoId={1} onClose={vi.fn()} onChanged={vi.fn()} {...props} />);
  await editorReady();
  return view;
}
