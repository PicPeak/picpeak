/**
 * Mobile-friendly picker buttons on the public TransferUploadPage (issue #2877).
 *
 * On coarse-pointer devices (Android/iOS phones and tablets), a single file
 * input with no `accept` opens the generic OS document chooser instead of the
 * native Android Photo Picker. We show dedicated Choose from Gallery, Take a
 * Photo, and Browse Files buttons — gated on the server's upload policy — while
 * keeping the generic `files-input` first in the DOM and leaving the desktop
 * dropzone unchanged on fine-pointer devices.
 */
import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: vi.fn() },
  useTranslation: () => ({
    t: (k: string, d?: unknown, o?: Record<string, unknown>) => {
      const opts = (typeof d === 'object' && d ? d : o || {}) as Record<string, unknown>;
      const text = typeof d === 'string' ? d : (opts.defaultValue as string | undefined) ?? k;
      return text.replace(/\{\{(\w+)\}\}/g, (_, name: string) => String(opts[name]));
    },
  }),
}));
vi.mock('react-toastify', () => ({ toast: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), success: vi.fn() } }));
vi.mock('../../../hooks/usePublicDarkMode', () => ({ usePublicDarkMode: () => undefined }));
vi.mock('../../../services/transfers.service', () => ({
  transfersService: { getUploadInfo: vi.fn(), upload: vi.fn(), uploadChunked: vi.fn() },
}));

import { toast } from 'react-toastify';
import { transfersService } from '../../../services/transfers.service';
import {
  TransferUploadPage,
  policyAllowsCameraPhoto,
  policyAllowsImages,
} from '../TransferUploadPage';

const MB = 1024 * 1024;

const baseInfo = {
  title: 'Send your photos',
  message: null,
  expires_at: '2026-11-01T00:00:00.000Z',
  max_size_mb: 50,
  max_files: 25,
  max_request_bytes: 100 * MB,
  accept_all: false,
  allowed_mime: ['image/jpeg', 'image/png', 'application/pdf'],
  allowed_extensions: ['.jpg', '.jpeg', '.png', '.pdf'],
};

const ok = { uploaded: 1, files: [], rejected_files: [], failed_files: [] };

function stubPointer(coarse: boolean) {
  const matchMedia = vi.fn().mockReturnValue({ matches: coarse });
  vi.stubGlobal('matchMedia', matchMedia);
  return matchMedia;
}

async function renderPage(overrides: Partial<typeof baseInfo> = {}) {
  vi.mocked(transfersService.getUploadInfo).mockResolvedValue({ ...baseInfo, ...overrides } as never);
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const view = render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter initialEntries={['/transfer-upload/tok']}>
        <Routes>
          <Route path="/transfer-upload/:token" element={<TransferUploadPage />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
  await screen.findByText('Send your photos');
  return view;
}

describe('TransferUploadPage policy helpers', () => {
  it('allows images when accept_all, a gallery image MIME, or a gallery image extension is present', () => {
    expect(policyAllowsImages({ accept_all: true, allowed_mime: [], allowed_extensions: [] })).toBe(true);
    expect(policyAllowsImages({ accept_all: false, allowed_mime: ['IMAGE/WEBP'], allowed_extensions: [] })).toBe(true);
    expect(policyAllowsImages({ accept_all: false, allowed_mime: [], allowed_extensions: ['.HEIC'] })).toBe(true);
    expect(policyAllowsImages({ accept_all: false, allowed_mime: ['application/pdf'], allowed_extensions: ['.pdf'] })).toBe(false);
    expect(policyAllowsImages({ accept_all: false, allowed_mime: ['image/svg+xml'], allowed_extensions: ['.svg'] })).toBe(false);
    expect(policyAllowsImages({ accept_all: false, allowed_mime: ['image/x-canon-cr2'], allowed_extensions: ['.cr2'] })).toBe(false);
    expect(policyAllowsImages({ accept_all: false, allowed_mime: ['image/tiff'], allowed_extensions: ['.tiff'] })).toBe(false);
    expect(policyAllowsImages({ accept_all: false, allowed_mime: ['image/bmp'], allowed_extensions: ['.bmp'] })).toBe(false);
  });

  it('allows camera capture only for accept_all, image/jpeg, or .jpg/.jpeg extensions', () => {
    expect(policyAllowsCameraPhoto({ accept_all: true, allowed_mime: [], allowed_extensions: [] })).toBe(true);
    expect(policyAllowsCameraPhoto({ accept_all: false, allowed_mime: ['IMAGE/JPEG'], allowed_extensions: [] })).toBe(true);
    expect(policyAllowsCameraPhoto({ accept_all: false, allowed_mime: [], allowed_extensions: ['.JPEG'] })).toBe(true);
    expect(policyAllowsCameraPhoto({ accept_all: false, allowed_mime: ['image/png'], allowed_extensions: ['.png'] })).toBe(false);
    expect(policyAllowsCameraPhoto({ accept_all: false, allowed_mime: ['application/pdf'], allowed_extensions: ['.pdf'] })).toBe(false);
  });
});

describe('TransferUploadPage mobile pickers', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(transfersService.upload).mockResolvedValue(ok as never);
    vi.mocked(transfersService.uploadChunked).mockResolvedValue(ok as never);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  describe('coarse-pointer device', () => {
    it('renders all 3 picker buttons and inputs in strict DOM order for image policy', async () => {
      const matchMedia = stubPointer(true);
      const { container } = await renderPage();

      expect(matchMedia).toHaveBeenCalledWith('(pointer: coarse)');
      expect(screen.getByRole('button', { name: 'Choose from Gallery' })).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Take a Photo' })).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Browse Files' })).toBeInTheDocument();
      expect(screen.queryByText('Click to choose files or drag them here')).toBeNull();

      const inputs = container.querySelectorAll('input[type="file"]');
      expect(inputs).toHaveLength(3);

      const filesInput = screen.getByTestId('files-input');
      expect(filesInput).toBe(inputs[0]);
      expect(filesInput).toHaveAttribute('multiple');
      expect(filesInput.getAttribute('accept')).toBeNull();
      expect(filesInput.getAttribute('capture')).toBeNull();

      const galleryInput = screen.getByTestId('gallery-input');
      expect(galleryInput).toBe(inputs[1]);
      expect(galleryInput).toHaveAttribute('multiple');
      expect(galleryInput).toHaveAttribute('accept', 'image/*');
      expect(galleryInput.getAttribute('capture')).toBeNull();

      const cameraInput = screen.getByTestId('camera-input');
      expect(cameraInput).toBe(inputs[2]);
      expect(cameraInput).toHaveAttribute('accept', 'image/*');
      expect(cameraInput).toHaveAttribute('capture', 'environment');
      expect(cameraInput).not.toHaveAttribute('multiple');
    });

    it('invokes .click() on the exact matching hidden input for each button', async () => {
      stubPointer(true);
      const user = userEvent.setup();
      await renderPage();

      const galleryClick = vi.spyOn(screen.getByTestId('gallery-input') as HTMLInputElement, 'click');
      const cameraClick = vi.spyOn(screen.getByTestId('camera-input') as HTMLInputElement, 'click');
      const filesClick = vi.spyOn(screen.getByTestId('files-input') as HTMLInputElement, 'click');

      await user.click(screen.getByRole('button', { name: 'Choose from Gallery' }));
      expect(galleryClick).toHaveBeenCalledTimes(1);
      expect(cameraClick).not.toHaveBeenCalled();
      expect(filesClick).not.toHaveBeenCalled();

      await user.click(screen.getByRole('button', { name: 'Take a Photo' }));
      expect(cameraClick).toHaveBeenCalledTimes(1);
      expect(galleryClick).toHaveBeenCalledTimes(1);
      expect(filesClick).not.toHaveBeenCalled();

      await user.click(screen.getByRole('button', { name: 'Browse Files' }));
      expect(filesClick).toHaveBeenCalledTimes(1);
    });
  });

  describe('fine-pointer desktop', () => {
    it('renders only the dropzone and files-input', async () => {
      const matchMedia = stubPointer(false);
      const { container } = await renderPage();

      expect(matchMedia).toHaveBeenCalledWith('(pointer: coarse)');
      expect(screen.getByText('Click to choose files or drag them here')).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Choose from Gallery' })).toBeNull();
      expect(screen.queryByRole('button', { name: 'Take a Photo' })).toBeNull();
      expect(screen.queryByRole('button', { name: 'Browse Files' })).toBeNull();

      const inputs = container.querySelectorAll('input[type="file"]');
      expect(inputs).toHaveLength(1);
      expect(inputs[0]).toBe(screen.getByTestId('files-input'));
      expect(screen.queryByTestId('gallery-input')).toBeNull();
      expect(screen.queryByTestId('camera-input')).toBeNull();
    });

    it('queues dropped files when idle and suppresses drops while uploading', async () => {
      stubPointer(false);
      vi.mocked(transfersService.upload).mockReturnValue(new Promise(() => {}));
      const user = userEvent.setup();
      await renderPage();

      const dropzoneButton = screen.getByRole('button', { name: 'Click to choose files or drag them here' });
      const dropWrapper = dropzoneButton.parentElement as HTMLElement;
      const droppedIdle = new File([new Uint8Array([1])], 'dropped.jpg', { type: 'image/jpeg' });
      fireEvent.drop(dropWrapper, { dataTransfer: { files: [droppedIdle] } });
      expect(screen.getByText('dropped.jpg')).toBeInTheDocument();

      await user.click(screen.getByRole('button', { name: /Upload 1 files/ }));
      await waitFor(() => expect(transfersService.upload).toHaveBeenCalledTimes(1));
      expect(dropzoneButton).toBeDisabled();

      const droppedBusy = new File([new Uint8Array([2])], 'ignored.jpg', { type: 'image/jpeg' });
      const dragOverEvent = new Event('dragover', { bubbles: true, cancelable: true });
      dropWrapper.dispatchEvent(dragOverEvent);
      expect(dragOverEvent.defaultPrevented).toBe(true);

      const dropEvent = new Event('drop', { bubbles: true, cancelable: true });
      Object.defineProperty(dropEvent, 'dataTransfer', { value: { files: [droppedBusy] } });
      dropWrapper.dispatchEvent(dropEvent);
      expect(dropEvent.defaultPrevented).toBe(true);
      expect(screen.queryByText('ignored.jpg')).toBeNull();
    });
  });

  describe('policy gating on coarse-pointer', () => {
    it('shows only Browse Files for a document-only policy', async () => {
      stubPointer(true);
      const { container } = await renderPage({
        accept_all: false,
        allowed_mime: ['application/pdf', 'application/zip'],
        allowed_extensions: ['.pdf', '.zip'],
      });

      expect(screen.queryByRole('button', { name: 'Choose from Gallery' })).toBeNull();
      expect(screen.queryByRole('button', { name: 'Take a Photo' })).toBeNull();
      expect(screen.getByRole('button', { name: 'Browse Files' })).toBeInTheDocument();
      expect(container.querySelectorAll('input[type="file"]')).toHaveLength(1);
      expect(screen.queryByTestId('gallery-input')).toBeNull();
      expect(screen.queryByTestId('camera-input')).toBeNull();
    });

    it('shows Choose from Gallery and Browse Files, hiding Take a Photo, for a PNG-only policy', async () => {
      stubPointer(true);
      const { container } = await renderPage({
        accept_all: false,
        allowed_mime: ['image/png'],
        allowed_extensions: ['.png'],
      });

      expect(screen.getByRole('button', { name: 'Choose from Gallery' })).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Take a Photo' })).toBeNull();
      expect(screen.getByRole('button', { name: 'Browse Files' })).toBeInTheDocument();
      expect(container.querySelectorAll('input[type="file"]')).toHaveLength(2);
      expect(screen.getByTestId('gallery-input')).toBeInTheDocument();
      expect(screen.queryByTestId('camera-input')).toBeNull();
    });

    it('shows all 3 options when accept_all is true even with empty allowed lists', async () => {
      stubPointer(true);
      await renderPage({ accept_all: true, allowed_mime: [], allowed_extensions: [] });

      expect(screen.getByRole('button', { name: 'Choose from Gallery' })).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Take a Photo' })).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Browse Files' })).toBeInTheDocument();
    });

    it('shows all 3 options for an extension-only JPEG policy', async () => {
      stubPointer(true);
      await renderPage({ accept_all: false, allowed_mime: [], allowed_extensions: ['.jpg'] });

      expect(screen.getByRole('button', { name: 'Choose from Gallery' })).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Take a Photo' })).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Browse Files' })).toBeInTheDocument();
    });
  });

  describe('selection and upload integration', () => {
    it('queues multiple photos from gallery-input and uploads them through transfersService.upload', async () => {
      stubPointer(true);
      const user = userEvent.setup();
      await renderPage();

      const photoA = new File([new Uint8Array([1])], 'a.jpg', { type: 'image/jpeg' });
      const photoB = new File([new Uint8Array([2])], 'b.png', { type: 'image/png' });
      await user.upload(screen.getByTestId('gallery-input') as HTMLInputElement, [photoA, photoB]);

      expect(screen.getByText('a.jpg')).toBeInTheDocument();
      expect(screen.getByText('b.png')).toBeInTheDocument();

      await user.click(screen.getByRole('button', { name: /Upload 2 files/ }));
      await waitFor(() => expect(screen.getByText('Thank you!')).toBeInTheDocument());
      expect(transfersService.upload).toHaveBeenCalledTimes(1);
      expect(vi.mocked(transfersService.upload).mock.calls[0][1]).toEqual([photoA, photoB]);
    });

    it('queues two consecutive camera captures with the same filename and resets input value', async () => {
      stubPointer(true);
      const user = userEvent.setup();
      await renderPage();

      const cameraInput = screen.getByTestId('camera-input') as HTMLInputElement;
      const shot1 = new File([new Uint8Array([1])], 'image.jpg', { type: 'image/jpeg' });
      const shot2 = new File([new Uint8Array([2])], 'image.jpg', { type: 'image/jpeg' });

      await user.upload(cameraInput, shot1);
      expect(cameraInput.value).toBe('');
      await user.upload(cameraInput, shot2);
      expect(cameraInput.value).toBe('');

      expect(screen.getAllByText('image.jpg')).toHaveLength(2);
    });

    it('rejects an unsupported file picked via gallery-input with a toast error', async () => {
      stubPointer(true);
      await renderPage({
        accept_all: false,
        allowed_mime: ['image/jpeg', 'image/png'],
        allowed_extensions: ['.jpg', '.png'],
      });

      const unsupported = new File([new Uint8Array([1])], 'photo.heic', { type: 'image/heic' });
      fireEvent.change(screen.getByTestId('gallery-input'), { target: { files: [unsupported] } });

      expect(toast.error).toHaveBeenCalledWith('Not an accepted file type: photo.heic');
      expect(screen.queryByText('photo.heic')).toBeNull();
    });

    it('queues a file selected through files-input (Browse Files)', async () => {
      stubPointer(true);
      const user = userEvent.setup();
      await renderPage();

      const pdf = new File([new Uint8Array([1])], 'contract.pdf', { type: 'application/pdf' });
      await user.upload(screen.getByTestId('files-input') as HTMLInputElement, pdf);

      expect(screen.getByText('contract.pdf')).toBeInTheDocument();
    });

    it('hides Choose from Gallery for non-gallery image MIMEs such as SVG or RAW', async () => {
      stubPointer(true);
      const { container } = await renderPage({
        accept_all: false,
        allowed_mime: ['image/svg+xml', 'image/x-canon-cr2'],
        allowed_extensions: ['.svg', '.cr2'],
      });

      expect(screen.queryByRole('button', { name: 'Choose from Gallery' })).toBeNull();
      expect(screen.queryByRole('button', { name: 'Take a Photo' })).toBeNull();
      expect(screen.getByRole('button', { name: 'Browse Files' })).toBeInTheDocument();
      expect(container.querySelectorAll('input[type="file"]')).toHaveLength(1);
    });

    it('disables all picker buttons and inputs while an upload is in progress', async () => {
      stubPointer(true);
      vi.mocked(transfersService.upload).mockReturnValue(new Promise(() => {}));
      const user = userEvent.setup();
      await renderPage();

      await user.upload(
        screen.getByTestId('gallery-input') as HTMLInputElement,
        new File([new Uint8Array([1])], 'a.jpg', { type: 'image/jpeg' }),
      );
      await user.click(screen.getByRole('button', { name: /Upload 1 files/ }));

      await waitFor(() => expect(transfersService.upload).toHaveBeenCalledTimes(1));
      expect(screen.getByRole('button', { name: 'Choose from Gallery' })).toBeDisabled();
      expect(screen.getByRole('button', { name: 'Take a Photo' })).toBeDisabled();
      expect(screen.getByRole('button', { name: 'Browse Files' })).toBeDisabled();
      expect(screen.getByTestId('files-input')).toBeDisabled();
      expect(screen.getByTestId('gallery-input')).toBeDisabled();
      expect(screen.getByTestId('camera-input')).toBeDisabled();
    });
  });
});
