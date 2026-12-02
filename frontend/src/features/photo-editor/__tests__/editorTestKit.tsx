/**
 * Shared set-up of the photo editor's component tests (issue 2619): the
 * service, toasts, i18n and the renderer are mocked here, once. Import this
 * file before anything of the editor.
 */
import React from 'react';
import { render, screen, waitFor } from '@testing-library/react';
import type { RenderOptions } from '@testing-library/react';
import { vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  service: {
    get: vi.fn(), baseImage: vi.fn(), developPreview: vi.fn(), save: vi.fn(), copyTo: vi.fn(), retry: vi.fn(),
    listPresets: vi.fn(), settings: vi.fn(), saveSettings: vi.fn(), createPreset: vi.fn(), renamePreset: vi.fn(), deletePreset: vi.fn(),
    developRaw: vi.fn(), countUndeveloped: vi.fn(), drawnComments: vi.fn(),
    listFilters: vi.fn(), lut: vi.fn(), saveLook: vi.fn(), importCube: vi.fn(), exportCube: vi.fn(), filterUsage: vi.fn(),
    updateFilter: vi.fn(), replaceFilterLut: vi.fn(), deleteFilter: vi.fn(), duplicate: vi.fn(),
  },
  // The app's confirm dialog: tests read the question and choose the answer.
  confirm: vi.fn(),
  toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() },
  // The mocked renderer: tests set the size of the picture it draws and what
  // the browser can do; it records its instances and the frames it was given.
  rendererView: {
    width: 600, height: 400, base: { width: 600, height: 400 }, backend: 'webgl2', webgl2: true, maxTexture: 8192,
    instances: [] as any[], frames: [] as any[],
  },
}));

export const { service, toast, rendererView, confirm } = mocks;

vi.mock('../../../services/photoEditor.service', () => ({ photoEditorService: mocks.service }));
vi.mock('react-toastify', () => ({ toast: mocks.toast, ToastContainer: ({ containerId }: { containerId: string }) => <div data-testid="toasts" data-container={containerId} /> }));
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
  useConfirm: () => mocks.confirm,
}));
vi.mock('../../../components/admin/AdminAuthenticatedImage', () => ({
  AdminAuthenticatedImage: ({ alt }: { alt: string }) => <img data-testid="thumbnail" alt={alt} />,
}));
vi.mock('../renderer', () => ({
  EditRenderer: class {
    backend = mocks.rendererView.backend;
    width = mocks.rendererView.base.width;
    height = mocks.rendererView.base.height;
    linear: boolean;
    canvas = document.createElement('canvas');
    onContextLost: (() => void) | null = null;
    constructor(source: any) {
      this.linear = 'data' in source;
      if (this.linear && !mocks.rendererView.webgl2) throw new Error('A RAW develop needs WebGL 2');
      mocks.rendererView.instances.push(this);
    }
    outputSize() {
      const { width, height } = mocks.rendererView;
      return { width, height, crop: { left: 0, top: 0, width, height } };
    }
    draw(frame: unknown) { mocks.rendererView.frames.push(frame); }
    readOutput() { return { width: 2, height: 1, data: new Uint8Array([0, 0, 0, 255, 255, 255, 255, 255]) }; }
    toneStats() { return { p005: -8, p10: -6, p50: -3, p99: -0.5, p995: -0.2, clipped: 0 }; }
    maxTextureSize() { return mocks.rendererView.maxTexture; }
    // A flat picture for the spot source search: every place looks alike, the nearest wins.
    searchImage() { return { width: 60, height: 40, lum: new Float32Array(60 * 40).fill(0.5) }; }
    luts = new Map<string, unknown>();
    hasLut(hash: string) { return this.luts.has(hash); }
    addLut(hash: string, lut: unknown) { this.luts.set(hash, lut); }
    dispose() {}
  },
}));

import { MemoryRouter } from 'react-router-dom';
import DisplayWindow from '../DisplayWindow';
import PhotoEditor from '../PhotoEditor';

/** The size the stage's box reports (CSS pixels). */
export const stageSize = { width: 968, height: 668 };
/** The frame the renderer was last asked to draw. */
export const lastFrame = () => rendererView.frames[rendererView.frames.length - 1];

export const photos = [1, 2].map((id) => ({ id, filename: `p${id}.cr3`, media_type: 'image', mime_type: 'image/x-canon-cr3' })) as any;
export const state = (id: number, params: unknown = null) => ({
  raw: true, source_version: 'abc', params, width: 6000, height: 4000,
});

/** Call in beforeEach: clears the mocks and answers the editor's first requests. */
export function resetEditorMocks() {
  vi.clearAllMocks();
  // What the editor keeps per browser: the filmstrip choice, closed RAW notices, the clipboard.
  localStorage.clear();
  sessionStorage.clear();
  Object.assign(rendererView, { width: 600, height: 400, base: { width: 600, height: 400 }, backend: 'webgl2', webgl2: true, maxTexture: 8192, instances: [], frames: [] });
  stageSize.width = 968;
  stageSize.height = 668;
  (globalThis as any).createImageBitmap = vi.fn().mockResolvedValue({ width: 600, height: 400 });
  service.baseImage.mockResolvedValue(new Blob());
  (globalThis as any).ResizeObserver = class { observe() {} disconnect() {} };
  // jsdom lays nothing out: the stage's box reports this size, drawn at once.
  Object.defineProperty(HTMLElement.prototype, 'clientWidth', { configurable: true, get(this: HTMLElement) { return this.hasAttribute('data-stage-box') ? stageSize.width : 0; } });
  Object.defineProperty(HTMLElement.prototype, 'clientHeight', { configurable: true, get(this: HTMLElement) { return this.hasAttribute('data-stage-box') ? stageSize.height : 0; } });
  (globalThis as any).requestAnimationFrame = (run: FrameRequestCallback) => { run(0); return 1; };
  service.get.mockImplementation(async (_e: number, id: number) => state(id));
  service.developPreview.mockResolvedValue({ width: 600, height: 400, data: new Uint16Array(600 * 400 * 3), exposureBias: 0 });
  service.listPresets.mockResolvedValue([]);
  service.settings.mockResolvedValue({ auto_develop_raw: false });
  service.listFilters.mockResolvedValue([]);
  service.lut.mockResolvedValue({ size: 2, data: new Float32Array(24) });
  service.drawnComments.mockResolvedValue([]);
  confirm.mockResolvedValue(true);
}

// Ready once the preview has a backend and its first frame is drawn: the frame
// follows the backend by one commit, and a test that reads lastFrame() right
// after opening must not get there first on a busy machine.
export const editorReady = () => waitFor(() => {
  expect(screen.getByLabelText('Edited preview').getAttribute('data-backend')).toBeTruthy();
  expect(rendererView.frames.length).toBeGreaterThan(0);
});

export async function openEditor(props: Partial<React.ComponentProps<typeof PhotoEditor>> = {}, options?: RenderOptions) {
  const view = render(<PhotoEditor eventId={1} photos={photos} initialPhotoId={1} onClose={vi.fn()} onChanged={vi.fn()} {...props} />, options);
  await editorReady();
  return view;
}

/** The second display's window, opened for the editor of `session`. */
export function openDisplay(session = 's1') {
  return render(<MemoryRouter initialEntries={[`/admin/photo-editor/display?session=${session}`]}><DisplayWindow /></MemoryRouter>);
}
