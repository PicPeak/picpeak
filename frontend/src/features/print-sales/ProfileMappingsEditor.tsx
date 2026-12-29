import { useMemo, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { ClipboardPaste, RefreshCw, Trash2 } from 'lucide-react';
import {
  Badge,
  Button,
  EmptyState,
  ErrorState,
  Input,
  Loading,
  Notice,
  Switch,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeaderCell,
  TableRow,
} from '../../components/common';
import { errorMessage } from '../album-products/model';
import {
  printLabConnections,
  type LabProfileMapping,
  type Profile,
} from './model';

const STALE_LABELS: Record<string, string> = {
  profile_missing: 'Stale: profile removed',
  revision_changed: 'Stale: revision changed',
  version_changed: 'Stale: version hash changed',
};

const ZONE_KEY_RE = /^[a-zA-Z0-9._-]+$/;

interface ParsedPresetItem {
  label?: string;
  profileId?: string;
  profileRevision?: number;
  externalProductCode: string;
  externalOptions: Record<string, string | number | boolean>;
  shippingZoneKey: string;
  shippingServiceCode: string;
}

function validateExternalOptions(
  text: string,
): { ok: true; value: Record<string, string | number | boolean>; count: number } | { ok: false; error: string } {
  const trimmed = text.trim();
  if (!trimmed) return { ok: true, value: {}, count: 0 };
  let candidate: unknown;
  try {
    candidate = JSON.parse(trimmed);
  } catch {
    return { ok: false, error: 'External options must be valid JSON (for example {"paperFinish": "lustre"}).' };
  }
  if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) {
    return { ok: false, error: 'External options must be a JSON object, not a list or primitive.' };
  }
  const normalized: Record<string, string | number | boolean> = {};
  for (const [key, val] of Object.entries(candidate as Record<string, unknown>)) {
    if (typeof val !== 'string' && typeof val !== 'number' && typeof val !== 'boolean') {
      return {
        ok: false,
        error: `Option "${key}" must be a string, number, or boolean.`,
      };
    }
    normalized[key] = val;
  }
  return { ok: true, value: normalized, count: Object.keys(normalized).length };
}

function parsePresetJson(raw: string): { ok: true; items: ParsedPresetItem[] } | { ok: false; error: string } {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: false, error: 'Paste a mapping JSON object or a { "profileMappings": [...] } preset first.' };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return { ok: false, error: 'Could not parse JSON. Check quotes, commas, and braces.' };
  }

  let list: unknown[] = [];
  if (Array.isArray(parsed)) {
    list = parsed;
  } else if (parsed && typeof parsed === 'object') {
    const obj = parsed as Record<string, unknown>;
    if (Array.isArray(obj.profileMappings)) {
      list = obj.profileMappings;
    } else if (Array.isArray(obj.mappings)) {
      list = obj.mappings;
    } else {
      list = [obj];
    }
  } else {
    return { ok: false, error: 'Expected a mapping JSON object or an array of mappings.' };
  }

  if (list.length === 0) {
    return { ok: false, error: 'No mapping entries found in the pasted JSON.' };
  }

  const items: ParsedPresetItem[] = [];
  for (let i = 0; i < list.length; i += 1) {
    const entry = list[i];
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      return { ok: false, error: `Entry #${i + 1} must be a JSON object.` };
    }
    const rec = entry as Record<string, unknown>;
    const code = typeof rec.externalProductCode === 'string' ? rec.externalProductCode.trim() : '';
    const service = typeof rec.shippingServiceCode === 'string' ? rec.shippingServiceCode.trim() : '';
    if (!code || !service) {
      return {
        ok: false,
        error: `Entry #${i + 1} requires both "externalProductCode" and "shippingServiceCode".`,
      };
    }
    let options: Record<string, string | number | boolean> = {};
    if (rec.externalOptions !== undefined && rec.externalOptions !== null) {
      const check = validateExternalOptions(JSON.stringify(rec.externalOptions));
      if (!check.ok) return { ok: false, error: `Entry #${i + 1}: ${check.error}` };
      options = check.value;
    }
    const profileIdRaw = typeof rec.profileId === 'string'
      ? rec.profileId
      : (typeof rec.picpeakProfileId === 'string' ? rec.picpeakProfileId : undefined);
    const revRaw = typeof rec.profileRevision === 'number'
      ? rec.profileRevision
      : (typeof rec.picpeakProfileRevision === 'number' ? rec.picpeakProfileRevision : undefined);

    items.push({
      label: typeof rec.label === 'string' ? rec.label : undefined,
      profileId: profileIdRaw,
      profileRevision: revRaw,
      externalProductCode: code,
      externalOptions: options,
      shippingZoneKey: typeof rec.shippingZoneKey === 'string' ? rec.shippingZoneKey.trim() : '',
      shippingServiceCode: service,
    });
  }

  return { ok: true, items };
}

export function ProfileMappingsEditor({
  connectionId,
  profiles,
  canManage,
}: {
  connectionId: string;
  profiles: Profile[];
  canManage: boolean;
}) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const queryKey = ['print-sales', 'connection-mappings', connectionId];
  const mappingsQuery = useQuery({
    queryKey,
    queryFn: () => printLabConnections.mappings(connectionId),
    refetchOnWindowFocus: false,
  });

  const [profileId, setProfileId] = useState('');
  const [profileRevision, setProfileRevision] = useState(1);
  const [profileVersionHash, setProfileVersionHash] = useState('');
  const [externalProductCode, setExternalProductCode] = useState('');
  const [externalOptionsText, setExternalOptionsText] = useState('{}');
  const [shippingZoneKey, setShippingZoneKey] = useState('');
  const [shippingServiceCode, setShippingServiceCode] = useState('');
  const [active, setActive] = useState(true);
  const [editorMode, setEditorMode] = useState<'add' | 'edit' | 'remap'>('add');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);

  const [showPresetDrawer, setShowPresetDrawer] = useState(false);
  const [presetText, setPresetText] = useState('');
  const [presetError, setPresetError] = useState('');
  const [parsedPresets, setParsedPresets] = useState<ParsedPresetItem[]>([]);

  const rows: LabProfileMapping[] = Array.isArray(mappingsQuery.data) ? mappingsQuery.data : [];
  const staleCount = rows.filter((r) => r.isStale).length;

  const optionsCheck = useMemo(() => validateExternalOptions(externalOptionsText), [externalOptionsText]);
  const zoneKeyTrimmed = shippingZoneKey.trim();
  const zoneKeyError = zoneKeyTrimmed && !ZONE_KEY_RE.test(zoneKeyTrimmed)
    ? t('printSales.zoneKeyFormatError', 'Use letters, numbers, dots, dashes, or underscores (no spaces).')
    : undefined;

  const selectProfile = (id: string) => {
    setProfileId(id);
    const match = profiles.find((p) => p.definition.id === id);
    if (match) {
      setProfileRevision(match.definition.revision);
      setProfileVersionHash('');
    }
  };

  const resetForm = () => {
    setProfileId('');
    setProfileRevision(1);
    setProfileVersionHash('');
    setExternalProductCode('');
    setExternalOptionsText('{}');
    setShippingZoneKey('');
    setShippingServiceCode('');
    setActive(true);
    setEditorMode('add');
    setError('');
  };

  const editMapping = (mapping: LabProfileMapping) => {
    setProfileId(mapping.profileId);
    setProfileRevision(mapping.profileRevision);
    setProfileVersionHash(mapping.profileVersionHash);
    setExternalProductCode(mapping.externalProductCode);
    setExternalOptionsText(JSON.stringify(mapping.externalOptions || {}, null, 2));
    setShippingZoneKey(mapping.shippingZoneKey || '');
    setShippingServiceCode(mapping.shippingServiceCode);
    setActive(mapping.active);
    setEditorMode('edit');
    setError('');
    setNotice('');
  };

  const remapToCurrent = (mapping: LabProfileMapping) => {
    const match = profiles.find((p) => p.definition.id === mapping.profileId);
    if (!match) return;
    setProfileId(match.definition.id);
    setProfileRevision(match.definition.revision);
    setProfileVersionHash('');
    setExternalProductCode(mapping.externalProductCode);
    setExternalOptionsText(JSON.stringify(mapping.externalOptions || {}, null, 2));
    setShippingZoneKey(mapping.shippingZoneKey || '');
    setShippingServiceCode(mapping.shippingServiceCode);
    setActive(mapping.active);
    setEditorMode('remap');
    setError('');
    setNotice('');
  };

  const applyPresetItem = (item: ParsedPresetItem) => {
    if (item.profileId && profiles.some((p) => p.definition.id === item.profileId)) {
      const match = profiles.find((p) => p.definition.id === item.profileId);
      setProfileId(item.profileId);
      setProfileRevision(item.profileRevision ?? match?.definition.revision ?? 1);
      setProfileVersionHash('');
    }
    setExternalProductCode(item.externalProductCode);
    setExternalOptionsText(JSON.stringify(item.externalOptions || {}, null, 2));
    setShippingZoneKey(item.shippingZoneKey);
    setShippingServiceCode(item.shippingServiceCode);
    setError('');
    setNotice(
      t('printSales.presetLoadedNotice', {
        sku: item.externalProductCode,
        defaultValue: 'Loaded preset SKU {{sku}} into the form. Choose a manufacturing profile and save.',
      })
    );
  };

  const handleParsePreset = () => {
    const result = parsePresetJson(presetText);
    if (!result.ok) {
      setPresetError(result.error);
      setParsedPresets([]);
      return;
    }
    setPresetError('');
    if (result.items.length === 1) {
      applyPresetItem(result.items[0]);
      setParsedPresets([]);
      setPresetText('');
      setShowPresetDrawer(false);
    } else {
      setParsedPresets(result.items);
    }
  };

  const save = async () => {
    setError('');
    setNotice('');
    if (!optionsCheck.ok) {
      setError(optionsCheck.error);
      return;
    }
    if (zoneKeyError) {
      setError(zoneKeyError);
      return;
    }

    setBusy(true);
    try {
      await printLabConnections.saveMapping(connectionId, {
        profileId,
        profileRevision: Number(profileRevision),
        ...(profileVersionHash.trim() ? { profileVersionHash: profileVersionHash.trim() } : {}),
        externalProductCode: externalProductCode.trim(),
        externalOptions: optionsCheck.value,
        shippingZoneKey: zoneKeyTrimmed || null,
        shippingServiceCode: shippingServiceCode.trim(),
        active,
      });
      await queryClient.invalidateQueries({ queryKey });
      resetForm();
      setNotice(t('printSales.mappingSaved', 'Profile mapping saved.'));
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const remove = async (mappingId: string) => {
    setBusy(true);
    setError('');
    setNotice('');
    try {
      await printLabConnections.deleteMapping(connectionId, mappingId);
      setConfirmDeleteId(null);
      await queryClient.invalidateQueries({ queryKey });
      setNotice(t('printSales.mappingDeleted', 'Profile mapping removed.'));
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const canSave = Boolean(
    profileId &&
    externalProductCode.trim() &&
    shippingServiceCode.trim() &&
    optionsCheck.ok &&
    !zoneKeyError
  );

  return (
    <div className="rounded-xl border border-line bg-panel p-4 space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="space-y-1 min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <h4 className="text-sm font-semibold text-heading">
              {t('printSales.profileMappingsTitle', 'Exact profile-revision mappings')}
            </h4>
            <Badge tone="neutral" appearance="outline">
              {t('printSales.mappingsCount', { count: rows.length, defaultValue: '{{count}} mapped' })}
            </Badge>
            {staleCount > 0 && (
              <Badge tone="warning" dot>
                {t('printSales.staleMappingsCount', { count: staleCount, defaultValue: '{{count}} stale' })}
              </Badge>
            )}
          </div>
          <p className="text-xs text-muted">
            {t(
              'printSales.profileMappingsHelp',
              'Mappings bind to a specific manufacturing profile revision and version hash. Editing a profile bumps its revision and marks older mappings as stale until explicitly re-mapped.'
            )}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {canManage && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              aria-expanded={showPresetDrawer}
              leftIcon={<ClipboardPaste className="w-3.5 h-3.5" />}
              onClick={() => {
                setShowPresetDrawer((v) => !v);
                setPresetError('');
              }}
            >
              {showPresetDrawer
                ? t('printSales.hidePresetImport', 'Close JSON paste')
                : t('printSales.pasteJsonPreset', 'Paste JSON preset')}
            </Button>
          )}
          <Button
            type="button"
            variant="ghost"
            size="sm"
            isLoading={mappingsQuery.isFetching}
            leftIcon={<RefreshCw className="w-3.5 h-3.5" />}
            onClick={() => { void mappingsQuery.refetch(); }}
          >
            {t('printSales.refresh', 'Refresh')}
          </Button>
        </div>
      </div>

      {canManage && showPresetDrawer && (
        <div className="rounded-lg border border-line bg-subtle p-3 space-y-3">
          <div className="space-y-1">
            <label htmlFor={`preset-json-${connectionId}`} className="block text-xs font-semibold text-heading">
              {t('printSales.pastePresetLabel', 'Paste mapping JSON or preset bundle')}
            </label>
            <p className="text-xs text-muted">
              {t(
                'printSales.pastePresetHelp',
                'Paste a single mapping object or a { "profileMappings": [...] } JSON preset to pre-fill SKU, options, and shipping fields.'
              )}
            </p>
          </div>
          <textarea
            id={`preset-json-${connectionId}`}
            className="input w-full font-mono text-xs h-auto min-h-24"
            rows={4}
            placeholder='{"externalProductCode": "PRINT-10X15-LUSTRE", "externalOptions": {"paperFinish": "lustre"}, "shippingZoneKey": "eu-standard", "shippingServiceCode": "SHIP-EU-TRACKED"}'
            value={presetText}
            onChange={(e) => {
              setPresetText(e.target.value);
              if (presetError) setPresetError('');
            }}
          />
          {presetError && <Notice tone="danger" size="sm">{presetError}</Notice>}
          <div className="flex flex-wrap items-center justify-end gap-2">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => {
                setPresetText('');
                setPresetError('');
                setParsedPresets([]);
                setShowPresetDrawer(false);
              }}
            >
              {t('common.cancel', 'Cancel')}
            </Button>
            <Button
              type="button"
              variant="secondary"
              size="sm"
              disabled={!presetText.trim()}
              onClick={handleParsePreset}
            >
              {t('printSales.parsePreset', 'Parse & load')}
            </Button>
          </div>
          {parsedPresets.length > 0 && (
            <div className="space-y-2 border-t border-line pt-2">
              <p className="text-xs font-medium text-heading">
                {t('printSales.selectPresetRow', 'Choose a preset entry to load into the form:')}
              </p>
              <ul className="space-y-1.5">
                {parsedPresets.map((item, idx) => (
                  <li
                    key={`${item.externalProductCode}-${idx}`}
                    className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-line bg-panel px-3 py-2 text-xs"
                  >
                    <div className="min-w-0">
                      <span className="font-medium text-heading">
                        {item.label || item.externalProductCode}
                      </span>
                      <span className="ml-2 font-mono text-muted">
                        {item.externalProductCode} · {item.shippingServiceCode}
                        {item.shippingZoneKey ? ` (${item.shippingZoneKey})` : ''}
                      </span>
                    </div>
                    <Button
                      type="button"
                      variant="secondary"
                      size="sm"
                      onClick={() => {
                        applyPresetItem(item);
                        setShowPresetDrawer(false);
                        setParsedPresets([]);
                        setPresetText('');
                      }}
                    >
                      {t('printSales.loadIntoForm', 'Load into form')}
                    </Button>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}

      {notice && <Notice tone="success" size="sm">{notice}</Notice>}

      {mappingsQuery.isPending && <Loading />}
      {mappingsQuery.isError && (
        <ErrorState
          size="inline"
          title={t('printSales.mappingsFailed', 'Could not load profile mappings')}
          message={errorMessage(mappingsQuery.error)}
          onRetry={() => { void mappingsQuery.refetch(); }}
          retrying={mappingsQuery.isFetching}
        />
      )}

      {mappingsQuery.isSuccess && rows.length === 0 && (
        <EmptyState
          size="inline"
          className="rounded-lg border border-dashed border-line bg-subtle"
          title={t('printSales.noMappingsTitle', 'No profile mappings yet')}
          description={t(
            'printSales.noMappings',
            'Map each active print variant below to the connector’s external product SKU and shipping service code.'
          )}
        />
      )}

      {rows.length > 0 && (
        <Table containerClassName="rounded-lg">
          <TableHead>
            <TableRow>
              <TableHeaderCell className="px-3 py-2">{t('printSales.colProfile', 'Profile & rev')}</TableHeaderCell>
              <TableHeaderCell className="px-3 py-2">{t('printSales.colExternalSku', 'External SKU')}</TableHeaderCell>
              <TableHeaderCell className="px-3 py-2">{t('printSales.colExternalOptions', 'Options')}</TableHeaderCell>
              <TableHeaderCell className="px-3 py-2">{t('printSales.colShipping', 'Shipping')}</TableHeaderCell>
              {canManage && (
                <TableHeaderCell align="right" className="px-3 py-2">
                  {t('common.actions', 'Actions')}
                </TableHeaderCell>
              )}
            </TableRow>
          </TableHead>
          <TableBody>
            {rows.map((mapping) => {
              const optionEntries = Object.entries(mapping.externalOptions || {});
              const isConfirmingDelete = confirmDeleteId === mapping.id;
              return (
                <TableRow
                  key={mapping.id}
                  className={mapping.isStale ? 'bg-warning-soft' : undefined}
                >
                  <TableCell className="px-3 py-2.5 align-top">
                    <div className="space-y-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="font-medium text-heading">
                          {mapping.profileLabel || mapping.profileId.slice(0, 8)}
                        </span>
                        <code className="rounded bg-inset px-1.5 py-0.5 font-mono text-[11px] text-body">
                          rev {mapping.profileRevision}
                        </code>
                        <Badge dot tone={mapping.active ? 'success' : 'neutral'}>
                          {mapping.active ? t('common.active', 'Active') : t('common.inactive', 'Inactive')}
                        </Badge>
                      </div>
                      <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-muted">
                        <span title={mapping.profileVersionHash} className="font-mono">
                          #{mapping.profileVersionHash.slice(0, 10)}
                        </span>
                        {mapping.isStale && (
                          <Badge tone="warning">
                            {t(
                              `printSales.staleReason.${mapping.staleReason || 'revision_changed'}`,
                              STALE_LABELS[mapping.staleReason || 'revision_changed'] || 'Stale'
                            )}
                          </Badge>
                        )}
                      </div>
                    </div>
                  </TableCell>

                  <TableCell className="px-3 py-2.5 align-top">
                    <code className="font-mono text-xs text-heading whitespace-nowrap">
                      {mapping.externalProductCode}
                    </code>
                  </TableCell>

                  <TableCell className="px-3 py-2.5 align-top">
                    {optionEntries.length > 0 ? (
                      <div className="flex flex-wrap gap-1">
                        {optionEntries.map(([k, v]) => (
                          <span
                            key={k}
                            className="inline-flex rounded bg-inset px-1.5 py-0.5 font-mono text-[11px] text-body"
                          >
                            {k}={String(v)}
                          </span>
                        ))}
                      </div>
                    ) : (
                      <span className="text-xs text-muted">—</span>
                    )}
                  </TableCell>

                  <TableCell className="px-3 py-2.5 align-top">
                    <div className="space-y-1">
                      <code className="block font-mono text-xs text-heading whitespace-nowrap">
                        {mapping.shippingServiceCode}
                      </code>
                      <span className="inline-flex rounded bg-inset px-1.5 py-0.5 font-mono text-[11px] text-muted whitespace-nowrap">
                        {t('printSales.zoneBadge', {
                          zone: mapping.shippingZoneKey || 'default',
                          defaultValue: 'zone: {{zone}}',
                        })}
                      </span>
                    </div>
                  </TableCell>

                  {canManage && (
                    <TableCell align="right" className="px-3 py-2.5 align-top whitespace-nowrap">
                      {isConfirmingDelete ? (
                        <div className="inline-flex flex-wrap items-center justify-end gap-1.5">
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            disabled={busy}
                            onClick={() => setConfirmDeleteId(null)}
                          >
                            {t('common.cancel', 'Cancel')}
                          </Button>
                          <Button
                            type="button"
                            variant="danger"
                            size="sm"
                            isLoading={busy}
                            onClick={() => remove(mapping.id)}
                          >
                            {t('printSales.confirmDeleteMapping', 'Confirm delete')}
                          </Button>
                        </div>
                      ) : (
                        <div className="inline-flex flex-wrap items-center justify-end gap-1">
                          {mapping.isStale && mapping.currentProfileRevision !== null && (
                            <Button
                              type="button"
                              variant="secondary"
                              size="sm"
                              disabled={busy}
                              onClick={() => remapToCurrent(mapping)}
                            >
                              {t('printSales.remapToCurrent', {
                                rev: mapping.currentProfileRevision,
                                defaultValue: 'Re-map to rev {{rev}}',
                              })}
                            </Button>
                          )}
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            disabled={busy}
                            onClick={() => editMapping(mapping)}
                          >
                            {t('common.edit', 'Edit')}
                          </Button>
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            disabled={busy}
                            aria-label={t('printSales.deleteMappingAria', {
                              sku: mapping.externalProductCode,
                              defaultValue: 'Delete mapping {{sku}}',
                            })}
                            leftIcon={<Trash2 className="w-3.5 h-3.5" />}
                            onClick={() => setConfirmDeleteId(mapping.id)}
                          >
                            {t('common.delete', 'Delete')}
                          </Button>
                        </div>
                      )}
                    </TableCell>
                  )}
                </TableRow>
              );
            })}
          </TableBody>
        </Table>
      )}

      {error && <Notice tone="danger" size="sm">{error}</Notice>}

      {canManage && (
        <fieldset disabled={busy} className="rounded-lg border border-line bg-subtle p-4 space-y-4">
          <legend className="sr-only">
            {t('printSales.addOrUpdateMapping', 'Add or update mapping')}
          </legend>

          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2">
              <h5 className="text-xs font-semibold uppercase tracking-wide text-heading">
                {editorMode === 'remap'
                  ? t('printSales.remappingTitle', {
                    rev: profileRevision,
                    defaultValue: 'Re-mapping to revision {{rev}}',
                  })
                  : editorMode === 'edit'
                    ? t('printSales.editingMappingTitle', 'Editing profile mapping')
                    : t('printSales.addOrUpdateMapping', 'Add or update mapping')}
              </h5>
              {editorMode !== 'add' && (
                <Badge tone="info" appearance="outline">
                  {editorMode === 'remap'
                    ? t('printSales.remapBadge', 'Updating revision')
                    : t('common.editing', 'Editing')}
                </Badge>
              )}
            </div>
            {editorMode !== 'add' && (
              <Button type="button" variant="ghost" size="sm" onClick={resetForm}>
                {t('printSales.cancelEditMapping', 'Cancel edit')}
              </Button>
            )}
          </div>

          <div className="grid gap-4 sm:grid-cols-2">
            <label className="block text-sm font-medium text-body">
              {t('printSales.manufacturingProfile', 'Manufacturing profile')}
              <select
                className="input mt-1.5 w-full font-normal"
                value={profileId}
                onChange={(e) => selectProfile(e.target.value)}
              >
                <option value="">{t('printSales.chooseProfile', 'Choose a profile')}</option>
                {profiles.map((p) => (
                  <option key={p.definition.id} value={p.definition.id}>
                    {(p.definition.labReference || p.definition.supplierName || p.definition.id.slice(0, 8))} · rev {p.definition.revision}
                  </option>
                ))}
              </select>
            </label>
            <Input
              type="number"
              min={1}
              label={t('printSales.profileRevision', 'Profile revision')}
              value={profileRevision}
              onChange={(e) => setProfileRevision(Number(e.target.value))}
            />
            <Input
              label={t('printSales.externalProductCode', 'External product code')}
              placeholder="PRINT-10X15-LUSTRE"
              className="font-mono text-sm"
              maxLength={200}
              value={externalProductCode}
              onChange={(e) => setExternalProductCode(e.target.value)}
            />
            <Input
              label={t('printSales.shippingServiceCode', 'Shipping service code')}
              placeholder="SHIP-EU-TRACKED"
              className="font-mono text-sm"
              maxLength={200}
              value={shippingServiceCode}
              onChange={(e) => setShippingServiceCode(e.target.value)}
            />
            <Input
              label={t('printSales.shippingZoneKey', 'Shipping zone key (blank = default)')}
              placeholder="default"
              className="font-mono text-sm"
              maxLength={64}
              value={shippingZoneKey}
              error={zoneKeyError}
              onChange={(e) => setShippingZoneKey(e.target.value)}
            />
            <div className="flex items-end pb-1">
              <Switch
                label={t('printSales.mappingActive', 'Mapping active')}
                checked={active}
                onChange={setActive}
              />
            </div>
          </div>

          <div className="space-y-1.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <label htmlFor={`ext-options-${connectionId}`} className="text-sm font-medium text-body">
                {t('printSales.externalOptionsJson', 'External options (JSON object)')}
              </label>
              <div className="flex items-center gap-2 text-xs">
                {optionsCheck.ok ? (
                  <>
                    <span className="text-muted">
                      {optionsCheck.count === 0
                        ? t('printSales.noOptionsSelected', 'No extra options')
                        : t('printSales.validOptionsCount', {
                          count: optionsCheck.count,
                          defaultValue: '{{count}} valid option(s)',
                        })}
                    </span>
                    {optionsCheck.count > 0 && (
                      <button
                        type="button"
                        className="text-accent hover:underline"
                        onClick={() => setExternalOptionsText(JSON.stringify(optionsCheck.value, null, 2))}
                      >
                        {t('printSales.formatJson', 'Format')}
                      </button>
                    )}
                  </>
                ) : (
                  <span className="text-danger-text font-medium">
                    {t('printSales.invalidJsonBadge', 'Invalid JSON')}
                  </span>
                )}
              </div>
            </div>
            <textarea
              id={`ext-options-${connectionId}`}
              aria-invalid={!optionsCheck.ok}
              className={`input w-full font-mono text-xs h-auto min-h-16 ${
                !optionsCheck.ok ? 'border-danger' : ''
              }`}
              rows={2}
              value={externalOptionsText}
              onChange={(e) => setExternalOptionsText(e.target.value)}
            />
            {!optionsCheck.ok && (
              <p className="text-xs text-danger-text" role="alert">
                {optionsCheck.error}
              </p>
            )}
          </div>

          <details className="text-xs text-muted" open={Boolean(profileVersionHash)}>
            <summary className="cursor-pointer select-none font-medium text-body hover:text-heading">
              {t('printSales.advancedVersionHashToggle', 'Advanced: pin specific profile version hash (optional)')}
            </summary>
            <div className="mt-2">
              <Input
                label={t('printSales.profileVersionHashOptional', 'Profile version hash (auto for current rev)')}
                className="font-mono text-xs"
                maxLength={64}
                value={profileVersionHash}
                helperText={t(
                  'printSales.profileVersionHashHelp',
                  'Leave blank to bind automatically to the current revision’s SHA-256 hash.'
                )}
                onChange={(e) => setProfileVersionHash(e.target.value)}
              />
            </div>
          </details>

          <div className="flex flex-wrap items-center justify-end gap-2 pt-2 border-t border-line-faint">
            <Button type="button" variant="ghost" size="sm" onClick={resetForm}>
              {t('common.reset', 'Reset')}
            </Button>
            <Button
              type="button"
              variant="secondary"
              size="sm"
              isLoading={busy}
              disabled={!canSave}
              onClick={save}
            >
              {t('printSales.saveMapping', 'Save mapping')}
            </Button>
          </div>
        </fieldset>
      )}
    </div>
  );
}
