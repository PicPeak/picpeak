import { api } from '../config/api';
import type { EditParams, EditPart, Lut } from '../features/photo-editor/editMath';
import type { KeyCombo } from '../features/photo-editor/keymap';
import type { CommentRow } from '../features/photo-editor/markings';
import type { CompareMode } from '../features/photo-editor/viewLayout';

/** A photo's edit as the editor opens it. */
interface PhotoEditState {
  /** A camera RAW the server develops: the editor works on its 16-bit develop. */
  raw: boolean;
  /** Names the original's bytes; the base and develop URLs carry it. */
  source_version: string;
  params: EditParams | null;
  /** The upright original: crops are fractions of it. */
  width: number | null;
  height: number | null;
  /** The picture the server retouches and a spot's budget there (null without the photo's size). */
  retouch?: { width: number; height: number; budget_bytes: number } | null;
}

export interface PhotoEditPreset {
  id: number;
  name: string;
  params: EditParams;
  /** Who made it, and whether this admin may rename or delete it (its maker, or settings.edit). */
  created_by?: number | null;
  can_manage?: boolean;
}

export type { EditPart };

/** The studio's editor settings (Settings, Editor): the same for every admin. */
export interface EditorSettings {
  auto_develop_raw: boolean;
  /** The save button offers "Save as duplicate". */
  offer_duplicate: boolean;
  /** An undeveloped RAW says so on the stage. */
  raw_notice: boolean;
  /** The filmstrip shows for an admin who has not chosen. */
  filmstrip: boolean;
  /** How the editor opens. */
  compare: CompareMode;
  /** The commands given other keys than the defaults. */
  shortcuts: Partial<Record<string, KeyCombo[]>>;
  /** Commands that lost a default key to a stored one (a command an upgrade added), and to which. */
  shortcut_notes?: Partial<Record<string, { taken_by: string }>>;
  /** Built-in filters the studio does not offer. */
  hidden_filters: string[];
}

/** A filter (film look): built in, or the studio's own. */
export interface PhotoEditFilter {
  id: string;
  name: string;
  builtin: boolean;
  hidden: boolean;
  /** The content hash of its LUT now. */
  lut: string;
  size: number | null;
  default_amount: number;
  source: 'builtin' | 'cube' | 'look';
  /** Who made it, and whether this admin may change it (its maker, or settings.edit; never a built-in). */
  created_by?: number | null;
  can_manage?: boolean;
}

const base = (eventId: number) => `/admin/photos/${eventId}/photos`;
// The comments of one photo read for their drawings.
const MARKINGS_LIMIT = 200;

export const photoEditorService = {
  async get(eventId: number, photoId: number): Promise<PhotoEditState> {
    return (await api.get<PhotoEditState>(`${base(eventId)}/${photoId}/edit`)).data;
  },

  /**
   * The unedited photo, the editor's canvas, at one of the sizes the server
   * offers (its long edge). `version` is the state's source_version, for the cache.
   */
  async baseImage(eventId: number, photoId: number, { version, size, signal }: { version: string; size: number; signal?: AbortSignal }): Promise<Blob> {
    const response = await api.get(`${base(eventId)}/${photoId}/edit/base`, {
      params: { v: version, size },
      responseType: 'blob',
      signal,
    });
    return response.data as Blob;
  },

  /**
   * A RAW photo's develop preview: 16-bit linear RGB at about 2048 px with
   * the server's header ("PPDV", a length, JSON, then the samples).
   */
  async developPreview(eventId: number, photoId: number, version: string, signal?: AbortSignal): Promise<{ width: number; height: number; data: Uint16Array; exposureBias: number }> {
    const response = await api.get(`${base(eventId)}/${photoId}/edit/develop`, { params: { v: version }, responseType: 'arraybuffer', signal });
    const buffer = response.data as ArrayBuffer;
    const view = new DataView(buffer);
    const magic = String.fromCharCode(...new Uint8Array(buffer, 0, 4));
    if (magic !== 'PPDV') throw new Error('Not a develop preview');
    const length = view.getUint32(4, true);
    const header = JSON.parse(new TextDecoder().decode(new Uint8Array(buffer, 8, length)));
    const start = 8 + length;
    const samples = header.width * header.height * 3;
    // Copied so the samples sit on a 2-byte boundary whatever the header's length.
    const data = new Uint16Array(buffer.slice(start, start + samples * 2));
    return { width: header.width, height: header.height, data, exposureBias: Number(header.exposureBias) || 0 };
  },

  /** How many RAW photos of the gallery a "develop all" would take: those without an edit. */
  async countUndeveloped(eventId: number): Promise<number> {
    return (await api.post<{ count: number }>(`${base(eventId)}/edit/develop`, { all: true, count_only: true })).data.count;
  },

  /** Develop RAW photos with the default look: these, or all of the gallery's. */
  async developRaw(eventId: number, target: { photoIds?: number[]; all?: boolean }): Promise<{ queued: number; photo_ids: number[] }> {
    const body = target.all ? { all: true } : { photo_ids: target.photoIds };
    return (await api.post(`${base(eventId)}/edit/develop`, body)).data;
  },

  async settings(): Promise<EditorSettings> {
    return (await api.get('/admin/photo-edit-presets/settings')).data;
  },

  async saveSettings(value: Partial<EditorSettings>): Promise<EditorSettings> {
    return (await api.put('/admin/photo-edit-presets/settings', value)).data;
  },

  /** Save an edit; null resets the photo to its original. */
  async save(eventId: number, photoId: number, params: EditParams | null): Promise<PhotoEditState> {
    return (await api.put<PhotoEditState>(`${base(eventId)}/${photoId}/edit`, { params })).data;
  },

  /**
   * Save an edit as a new photo: a copy of this one's original, placed right
   * after it, with the edit; this photo is left as it is. The copy is
   * processed like an upload, then its edit is applied.
   */
  async duplicate(eventId: number, photoId: number, params: EditParams): Promise<{ id: number; filename: string; original_filename: string }> {
    return (await api.post(`${base(eventId)}/${photoId}/edit/duplicate`, { params })).data;
  },

  /** Copy to these photos; `missing` names those no longer in the gallery (deleted since they were chosen). */
  async copyTo(eventId: number, photoIds: number[], params: EditParams, parts: EditPart[]): Promise<{ queued: number; skipped: number[]; missing?: number[] }> {
    return (await api.post(`${base(eventId)}/edit/batch`, { photo_ids: photoIds, params, parts })).data;
  },

  /** Try failed renders again now (progress is read from the photo list). */
  async retry(eventId: number, photoIds: number[]): Promise<{ retried: number }> {
    return (await api.post(`${base(eventId)}/edit/retry`, { photo_ids: photoIds })).data;
  },

  /**
   * The photo's comments, their drawings in the original photo's frame: every
   * comment the admin viewer lists, hidden ones too (markings.ts toMarkings).
   */
  async drawnComments(eventId: number, photoId: number): Promise<CommentRow[]> {
    const response = await api.get(`/admin/feedback/events/${eventId}/feedback`, {
      params: { type: 'comment', status: 'all', photoId, annotations: 'original', limit: MARKINGS_LIMIT },
    });
    return response.data.feedback ?? [];
  },

  async listPresets(): Promise<PhotoEditPreset[]> {
    return (await api.get<{ presets: PhotoEditPreset[] }>('/admin/photo-edit-presets')).data.presets;
  },

  async createPreset(name: string, params: EditParams): Promise<PhotoEditPreset> {
    return (await api.post<PhotoEditPreset>('/admin/photo-edit-presets', { name, params })).data;
  },

  async renamePreset(id: number, name: string): Promise<PhotoEditPreset> {
    return (await api.put<PhotoEditPreset>(`/admin/photo-edit-presets/${id}`, { name })).data;
  },

  async deletePreset(id: number): Promise<void> {
    await api.delete(`/admin/photo-edit-presets/${id}`);
  },

  async listFilters(): Promise<PhotoEditFilter[]> {
    return (await api.get<{ filters: PhotoEditFilter[] }>('/admin/photo-edit-filters')).data.filters;
  },

  /** A LUT by its content hash (it never changes, so it is fetched once). */
  async lut(hash: string): Promise<Lut> {
    const { size, data } = (await api.get<{ size: number; data: string }>(`/admin/photo-edit-filters/luts/${hash}`)).data;
    const bytes = Uint8Array.from(atob(data), (c) => c.charCodeAt(0));
    const view = new DataView(bytes.buffer);
    return { size, data: Float32Array.from({ length: bytes.length / 2 }, (_, i) => view.getUint16(i * 2, true) / 65535) };
  },

  /** The light and colour of an edit, saved as a filter. */
  async saveLook(name: string, params: EditParams): Promise<PhotoEditFilter> {
    return (await api.post<PhotoEditFilter>('/admin/photo-edit-filters', { name, params })).data;
  },

  async importCube(cube: string, name?: string): Promise<PhotoEditFilter> {
    return (await api.post<PhotoEditFilter>('/admin/photo-edit-filters/import', { cube, ...(name ? { name } : {}) })).data;
  },

  async exportCube(id: string): Promise<Blob> {
    return (await api.get(`/admin/photo-edit-filters/${id}/cube`, { responseType: 'blob' })).data as Blob;
  },

  async filterUsage(id: string): Promise<{ photos: number; presets: number }> {
    return (await api.get(`/admin/photo-edit-filters/${id}/usage`)).data;
  },

  async updateFilter(id: string, change: { name?: string; default_amount?: number }): Promise<PhotoEditFilter> {
    return (await api.put<PhotoEditFilter>(`/admin/photo-edit-filters/${id}`, change)).data;
  },

  async replaceFilterLut(id: string, cube: string): Promise<PhotoEditFilter> {
    return (await api.put<PhotoEditFilter>(`/admin/photo-edit-filters/${id}/lut`, { cube })).data;
  },

  async deleteFilter(id: string): Promise<void> {
    await api.delete(`/admin/photo-edit-filters/${id}`);
  },
};
