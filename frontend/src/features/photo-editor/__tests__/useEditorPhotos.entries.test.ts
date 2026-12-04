/**
 * Every place that opens the photo editor gives it its photos through
 * useEditorPhotos (the gallery's whole listing, polled, with duplicates), so
 * no entry hands it a filtered list whose saved photo then drops out of the
 * footer's view (Codex round 63, issue 2619).
 */
import { describe, expect, it } from 'vitest';

const sources = import.meta.glob(['/src/**/*.tsx', '!/src/**/__tests__/**', '!/src/features/photo-editor/**'], {
  query: '?raw', import: 'default', eager: true,
}) as Record<string, string>;

describe('photo editor entries', () => {
  it('each one takes its photos from useEditorPhotos', () => {
    const entries = Object.entries(sources).filter(([, text]) => text.includes("photo-editor/PhotoEditor')"));
    expect(entries.map(([path]) => path).sort()).toEqual([
      '/src/components/admin/AdminPhotoViewer.tsx',
      '/src/pages/admin/event-details/PhotosTab.tsx',
    ]);
    for (const [path, text] of entries) {
      expect([path, /useEditorPhotos\(/.test(text)]).toEqual([path, true]);
      expect([path, /photos=\{editorPhotos\}/.test(text)]).toEqual([path, true]);
    }
  });
});
