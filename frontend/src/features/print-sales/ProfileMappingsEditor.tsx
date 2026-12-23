import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { Badge, Button, ErrorState, Input, Loading, Notice, Switch } from '../../components/common';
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
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const rows: LabProfileMapping[] = Array.isArray(mappingsQuery.data) ? mappingsQuery.data : [];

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
    setError('');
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
    setError('');
  };

  const save = async () => {
    setError('');
    let parsedOptions: Record<string, string | number | boolean> = {};
    try {
      const candidate = JSON.parse(externalOptionsText || '{}');
      if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) {
        throw new Error('External options must be a JSON object');
      }
      parsedOptions = candidate;
    } catch (err) {
      setError(err instanceof Error ? err.message : t('printSales.invalidJsonOptions', 'External options must be valid JSON'));
      return;
    }

    setBusy(true);
    try {
      await printLabConnections.saveMapping(connectionId, {
        profileId,
        profileRevision: Number(profileRevision),
        ...(profileVersionHash.trim() ? { profileVersionHash: profileVersionHash.trim() } : {}),
        externalProductCode: externalProductCode.trim(),
        externalOptions: parsedOptions,
        shippingZoneKey: shippingZoneKey.trim() || null,
        shippingServiceCode: shippingServiceCode.trim(),
        active,
      });
      await queryClient.invalidateQueries({ queryKey });
      resetForm();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const remove = async (mappingId: string) => {
    setBusy(true);
    setError('');
    try {
      await printLabConnections.deleteMapping(connectionId, mappingId);
      await queryClient.invalidateQueries({ queryKey });
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="rounded-md border border-line bg-subtle p-3 space-y-3">
      <div className="flex items-center justify-between gap-2">
        <h4 className="text-sm font-semibold">
          {t('printSales.profileMappingsTitle', 'Exact profile-revision mappings')}
        </h4>
        <Button
          variant="ghost"
          size="sm"
          isLoading={mappingsQuery.isFetching}
          onClick={() => { void mappingsQuery.refetch(); }}
        >
          {t('printSales.refresh', 'Refresh')}
        </Button>
      </div>

      <p className="text-xs text-muted">
        {t(
          'printSales.profileMappingsHelp',
          'Mappings bind to a specific manufacturing profile revision and version hash. Editing a profile bumps its revision and marks older mappings as stale until explicitly re-mapped.'
        )}
      </p>

      {mappingsQuery.isPending && <Loading />}
      {mappingsQuery.isError && (
        <ErrorState
          size="inline"
          title={t('printSales.mappingsFailed', 'Could not load profile mappings')}
          message={errorMessage(mappingsQuery.error)}
          onRetry={() => { void mappingsQuery.refetch(); }}
        />
      )}

      {mappingsQuery.isSuccess && rows.length === 0 && (
        <p className="text-sm text-muted">
          {t('printSales.noMappings', 'No profile mappings configured for this connection yet.')}
        </p>
      )}

      {rows.length > 0 && (
        <ul className="space-y-2">
          {rows.map((mapping) => (
            <li key={mapping.id} className="rounded border border-line p-2.5 text-sm space-y-1.5">
              <div className="flex flex-wrap items-center gap-2 justify-between">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-medium">
                    {mapping.profileLabel || mapping.profileId.slice(0, 8)} · rev {mapping.profileRevision}
                  </span>
                  <Badge tone={mapping.active ? 'success' : 'neutral'}>
                    {mapping.active ? t('common.active', 'Active') : t('common.inactive', 'Inactive')}
                  </Badge>
                  {mapping.isStale && (
                    <Badge tone="warning">
                      {t(
                        `printSales.staleReason.${mapping.staleReason || 'revision_changed'}`,
                        STALE_LABELS[mapping.staleReason || 'revision_changed'] || 'Stale'
                      )}
                    </Badge>
                  )}
                </div>
                {canManage && (
                  <div className="flex flex-wrap gap-2">
                    {mapping.isStale && mapping.currentProfileRevision !== null && (
                      <Button variant="secondary" size="sm" disabled={busy} onClick={() => remapToCurrent(mapping)}>
                        {t('printSales.remapToCurrent', 'Re-map to rev {{rev}}', { rev: mapping.currentProfileRevision })}
                      </Button>
                    )}
                    <Button variant="ghost" size="sm" disabled={busy} onClick={() => editMapping(mapping)}>
                      {t('common.edit', 'Edit')}
                    </Button>
                    <Button variant="ghost" size="sm" disabled={busy} onClick={() => remove(mapping.id)}>
                      {t('common.delete', 'Delete')}
                    </Button>
                  </div>
                )}
              </div>
              <p className="text-xs text-muted break-all">
                {t('printSales.externalProduct', 'External SKU')}: <code>{mapping.externalProductCode}</code> ·{' '}
                {t('printSales.shippingZone', 'Zone')}: <code>{mapping.shippingZoneKey || 'default'}</code> ·{' '}
                {t('printSales.shippingService', 'Service')}: <code>{mapping.shippingServiceCode}</code> ·{' '}
                {t('printSales.versionHash', 'Hash')}: <code title={mapping.profileVersionHash}>{mapping.profileVersionHash.slice(0, 12)}…</code>
              </p>
            </li>
          ))}
        </ul>
      )}

      {error && <Notice tone="danger">{error}</Notice>}

      {canManage && (
        <fieldset disabled={busy} className="border-t border-line pt-3 space-y-3">
          <legend className="text-xs font-semibold uppercase tracking-wide text-muted">
            {t('printSales.addOrUpdateMapping', 'Add or update mapping')}
          </legend>
          <div className="grid gap-3 sm:grid-cols-2">
            <label className="block text-sm">
              {t('printSales.manufacturingProfile', 'Manufacturing profile')}
              <select
                className="input w-full"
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
              maxLength={200}
              value={externalProductCode}
              onChange={(e) => setExternalProductCode(e.target.value)}
            />
            <Input
              label={t('printSales.shippingServiceCode', 'Shipping service code')}
              maxLength={200}
              value={shippingServiceCode}
              onChange={(e) => setShippingServiceCode(e.target.value)}
            />
            <Input
              label={t('printSales.shippingZoneKey', 'Shipping zone key (blank = default)')}
              maxLength={64}
              value={shippingZoneKey}
              onChange={(e) => setShippingZoneKey(e.target.value)}
            />
            <Input
              label={t('printSales.profileVersionHashOptional', 'Profile version hash (auto for current rev)')}
              maxLength={64}
              value={profileVersionHash}
              onChange={(e) => setProfileVersionHash(e.target.value)}
            />
          </div>
          <label className="block text-sm">
            {t('printSales.externalOptionsJson', 'External options (JSON object)')}
            <textarea
              className="input w-full font-mono text-xs h-auto min-h-16"
              rows={2}
              value={externalOptionsText}
              onChange={(e) => setExternalOptionsText(e.target.value)}
            />
          </label>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <Switch
              label={t('printSales.mappingActive', 'Mapping active')}
              checked={active}
              onChange={setActive}
            />
            <div className="flex gap-2">
              <Button variant="ghost" size="sm" onClick={resetForm}>
                {t('common.reset', 'Reset')}
              </Button>
              <Button
                variant="secondary"
                size="sm"
                disabled={!profileId || !externalProductCode.trim() || !shippingServiceCode.trim()}
                onClick={save}
              >
                {t('printSales.saveMapping', 'Save mapping')}
              </Button>
            </div>
          </div>
        </fieldset>
      )}
    </div>
  );
}
