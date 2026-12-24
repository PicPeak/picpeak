import { useEffect, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router-dom';
import { Package, Plug, RefreshCw } from 'lucide-react';
import { Button, Loading, EmptyState, ErrorState, Notice, Badge } from '../../components/common';
import { SettingsSaveBar } from '../../components/admin/SettingsSaveBar';
import { usePermissions } from '../../contexts/PermissionsContext';
import { useFeatureEnabled } from '../../contexts/FeatureFlagsContext';
import { useLocalizedDate } from '../../hooks/useLocalizedDate';
import { errorMessage } from '../album-products/model';
import { formatMoneyMinor } from '../../utils/money';
import { ProfileEditor } from './ProfileEditor';
import { DeliveryEditor } from './DeliveryEditor';
import { ManualLabsSection } from './ManualLabsSection';
import { ApiConnectionsSection } from './ApiConnectionsSection';
import { ApiFulfilmentPanel } from './ApiFulfilmentPanel';
import { printSales, printLabConnections, type Settings, type Order, type Profile, type LabConnectionOption } from './model';
import { downloadPrintFile, DownloadStatusUnavailable } from './download';
function newProfile(): Profile {
  return { cataloguePresetId: 0, definition: { id: crypto.randomUUID(), revision: 1, enabled: false, labReference: '',
    selection: { productId: '', productVersion: '', values: {} }, manufacturing: { capability: 'single-photo-rectangle',
      trimMm: { width: 100, height: 150 }, bleedMm: { top: 0, right: 0, bottom: 0, left: 0 },
      safeInsetMm: { top: 0, right: 0, bottom: 0, left: 0 }, resolution: { targetDpi: 300, minimumDpi: 150 },
      output: { format: 'jpeg', colourSpace: 'srgb' }, fitModes: ['cover', 'contain'] } } };
}
function StudioOrder({ initial, connections, printLabApiEnabled, isSuperAdmin, onUpdated }: {
  initial: Order;
  connections: LabConnectionOption[];
  printLabApiEnabled: boolean;
  isSuperAdmin: boolean;
  onUpdated: () => void;
}) {
  const { hasPermission } = usePermissions(), enabled = useFeatureEnabled('printSales'), { formatDateTime } = useLocalizedDate();
  const canFiles = enabled && ['products.configure', 'bills.manage', 'customers.view'].every(hasPermission);
  const canManage = enabled && ['products.configure', 'bills.manage', 'customers.edit'].every(hasPermission);
  const canLabManage = ['products.configure', 'bills.manage', 'customers.edit'].every(hasPermission);
  const { t } = useTranslation(), [order, setOrder] = useState(initial), [busy, setBusy] = useState(false),
    [reference, setReference] = useState(initial.supplierReference || ''), [tracking, setTracking] = useState(initial.tracking || ''), [note, setNote] = useState(''),
    [notice, setNotice] = useState(''), [orderError, setOrderError] = useState('');
  const downloadController = useRef<AbortController | null>(null);
  useEffect(() => () => downloadController.current?.abort(), []);
  useEffect(() => { setOrder(initial); }, [initial]);
  const act = async (action: string) => {
    setBusy(true); setOrderError(''); setNotice('');
    try {
      const result = await printSales.action(order.id, action, { artworkVersion: order.artworkVersion, supplierReference: reference, tracking, note });
      setOrder(result);
      if (result.repair) setNotice(result.repair === 'healthy'
        ? t('printSales.filesHealthy', 'Production files checked; no repair needed.')
        : t('printSales.repairQueued', 'Repair queued. Review the new production files before submitting them to the lab.'));
    }
    catch (e) { setOrderError(errorMessage(e)); } finally { setBusy(false); }
  };
  const download = async (kind: string) => {
    setBusy(true); setOrderError(''); setNotice(t('printSales.checkingDownload', 'Checking the file before download…'));
    const controller = new AbortController(); downloadController.current = controller;
    try {
      await downloadPrintFile(order.id, kind, controller.signal, status => {
        if (status === 'downloading') setNotice(t('printSales.transferringDownload', 'Sending the file to your browser…'));
      });
      setNotice(t('printSales.downloadTransferred', 'File sent. Check your browser downloads.'));
    } catch (e) {
      if (!controller.signal.aborted) {
        setNotice(''); setOrderError(e instanceof DownloadStatusUnavailable
          ? t('printSales.downloadStatusUnavailable', 'Download status could not be checked. Check your browser downloads before trying again.') : errorMessage(e));
      }
    } finally { if (!controller.signal.aborted) setBusy(false); }
  };
  return <details className="rounded-xl border border-line bg-panel p-4 space-y-3"><summary className="cursor-pointer list-none flex flex-wrap items-center justify-between gap-2 text-sm">
    <span className="font-medium text-heading">
      <span className="font-mono">{order.id.slice(0, 8)}</span> · {t('printSales.photoItems', { count: order.items?.length || 0, defaultValue: '{{count}} photo items' })} · <span className="tabular-nums">{order.currency && formatMoneyMinor(order.totalMinor, order.currency)}</span>
    </span>
    <span className="inline-flex flex-wrap items-center gap-2"><Badge dot tone={order.status === 'cancelled' ? 'storno' : order.status === 'dispatched' ? 'success' : 'neutral'}>
      {({ capturing: t('printSales.statusCapturing', 'Preparing quotation'), quoted: t('printSales.statusQuoted', 'Awaiting confirmation'),
        accepted: t('printSales.orderConfirmed', 'Order confirmed'), dispatched: t('printSales.dispatched', 'Dispatched'),
        failed: t('printSales.statusFailed', 'Quotation failed'), expired: t('printSales.statusExpired', 'Expired'), resolved: t('printSales.closedManually', 'Closed manually'), cancelled: t('printSales.orderCancelled', 'Order cancelled') } as Record<string, string>)[order.status] || t('printSales.unknownStatus', 'Unknown status')}
    </Badge><Badge dot tone={order.renderStatus === 'failed' ? 'danger' : order.renderStatus === 'ready' ? 'success' : 'info'}>
      {({ queued: t('printSales.artworkQueued', 'Artwork queued'),
        running: t('printSales.artworkRunning', 'Preparing artwork'), ready: t('printSales.artworkReady', 'Artwork ready'),
        failed: t('printSales.artworkFailed', 'Artwork preparation failed'), cancelled: t('printSales.artworkStopped', 'Artwork preparation stopped') } as Record<string, string>)[order.renderStatus] || t('printSales.unknownStatus', 'Unknown status')}
    </Badge></span></summary>
    <div className="pt-2 border-t border-line-faint space-y-3">
      {order.invoiceId && <Link className="text-sm text-accent hover:underline inline-block" to={`/admin/clients/bills/${order.invoiceId}`}>{t('printSales.openInvoice', 'Open native invoice')} #{order.invoiceId}</Link>}
      <p className="text-sm text-body">{order.buyerEmail} · {order.delivery && Object.values(order.delivery).filter(Boolean).join(', ')}</p>
      <ul className="text-sm text-body space-y-1">{order.items?.map((i, n) => <li key={n}>{i.filename} — {i.selection.product.name} × {i.quantity}</li>)}</ul>
      {order.needsAttention && <Notice tone="warning" size="sm">{t('printSales.needsAttention', 'This order needs studio attention. Payment and file preparation are checked separately.')}</Notice>}
      {notice && <p role="status" className="text-sm text-muted">{notice}</p>}
      {orderError && <Notice tone="danger">{orderError}</Notice>}
      <fieldset disabled={busy} className="min-w-0 flex flex-wrap gap-3">
        {order.acceptedAt && ['accepted', 'dispatched'].includes(order.status) && order.renderStatus === 'ready' && !order.purgedAt && <>
          {canFiles && <Button variant="secondary" size="sm" onClick={() => download('pack')}>{t('printSales.supplierPack', 'Supplier pack')}</Button>}
          {canFiles && <Button variant="secondary" size="sm" onClick={() => download('sheet')}>{t('printSales.orderSheet', 'Studio order sheet')}</Button>}
          {canManage && !order.submittedAt && <Button variant="secondary" size="sm" onClick={() => act('review')}>{t('printSales.recordReview', 'I checked these production files')}</Button>}
          {canManage && order.reviewedAt && !order.submittedAt && <label className="text-sm text-body">{t('printSales.externalReference', 'Lab order reference')}
            <input className="input mt-1" value={reference} onChange={e => setReference(e.target.value)} maxLength={200} />
            <Button className="mt-2" size="sm" disabled={!reference.trim()} onClick={() => act('submit')}>{t('printSales.recordSubmission', 'Record manual lab submission')}</Button></label>}
          {canManage && order.submittedAt && !order.dispatchedAt && <label className="text-sm text-body">{t('printSales.tracking', 'Tracking / dispatch note')}
            <input className="input mt-1" value={tracking} onChange={e => setTracking(e.target.value)} maxLength={500} />
            <Button className="mt-2" size="sm" onClick={() => act('dispatch')}>{t('printSales.recordDispatch', 'Record dispatch')}</Button></label>}
        </>}
        {canManage && order.status === 'accepted' && !order.submittedAt && !order.purgedAt && ['ready', 'failed'].includes(order.renderStatus) && <Button variant="secondary" size="sm" onClick={() => act('repair')}>{t('printSales.repairFiles', 'Check and repair production files')}</Button>}
        {canManage && !order.submittedAt && ['capturing', 'quoted', 'failed', 'accepted'].includes(order.status) && <Button variant="secondary" size="sm" onClick={() => act('cancel')}>{t('printSales.cancelAfterInvoice', 'Cancel order after native invoice correction')}</Button>}
        {canManage && order.status === 'accepted' && <label className="text-sm text-body">{t('printSales.resolveNote', 'Reason for closing (only once the invoice is cancelled)')}
          <input className="input mt-1" value={note} onChange={e => setNote(e.target.value)} maxLength={500} />
          <Button className="mt-2" variant="secondary" size="sm" disabled={!note.trim()} onClick={() => act('resolve')}>{t('printSales.resolveOrder', 'Close order manually')}</Button></label>}
      </fieldset>
      {order.supplierReference && <p className="text-sm text-body">{t('printSales.labReference', 'Lab reference or production code')}: <span className="font-mono">{order.supplierReference}</span></p>}
      {order.dispatchedAt && <p className="text-sm text-body">{t('printSales.dispatched', 'Dispatched')}: {formatDateTime(order.dispatchedAt)} {order.tracking}</p>}
      <ApiFulfilmentPanel
        order={order}
        connections={connections}
        printSalesEnabled={enabled}
        printLabApiEnabled={printLabApiEnabled}
        canManage={canLabManage}
        isSuperAdmin={isSuperAdmin}
        onUpdated={onUpdated}
      />
    </div>
  </details>;
}
export function PrintSalesAdminPage() {
  const { t } = useTranslation(), { hasPermission, isSuperAdmin = false } = usePermissions(), enabled = useFeatureEnabled('printSales');
  const printLabApiEnabled = useFeatureEnabled('printLabApi');
  const catalogueEnabled = useFeatureEnabled('albumProducts'), billsEnabled = useFeatureEnabled('bills');
  const canSettings = hasPermission('products.view');
  const canConfigure = enabled && catalogueEnabled && billsEnabled && hasPermission('products.manage') && hasPermission('bills.manage');
  const canOrders = canSettings && hasPermission('bills.view') && hasPermission('customers.view');
  const canLabManage = ['products.configure', 'bills.manage', 'customers.edit'].every(hasPermission);
  const canManageMappings = hasPermission('products.manage') && hasPermission('bills.manage');
  const client = useQueryClient();
  const [saved, setSaved] = useState<Settings>(), [draft, setDraft] = useState<Settings>(),
    [error, setError] = useState(''), [busy, setBusy] = useState(false), [offset, setOffset] = useState(0);
  const settings = useQuery({ queryKey: ['print-sales', 'settings'], queryFn: printSales.settings, enabled: canSettings, refetchOnWindowFocus: false });
  const orders = useQuery({ queryKey: ['print-sales', 'orders', offset], queryFn: () => printSales.orders(offset), enabled: canOrders,
    refetchInterval: query => enabled && query.state.data?.some(o => ['queued', 'running'].includes(o.renderStatus)) ? 10000 : false });
  const connections = useQuery({
    queryKey: ['print-sales', isSuperAdmin ? 'connections' : 'connection-options'],
    queryFn: () => (isSuperAdmin ? printLabConnections.list() : printLabConnections.options()),
    enabled: printLabApiEnabled && (isSuperAdmin || canLabManage),
    refetchOnWindowFocus: false,
  });
  const isDirty = JSON.stringify(saved) !== JSON.stringify(draft);
  useEffect(() => {
    // Refresh clean settings, but retain an edited draft and its optimistic revision after a refetch.
    if (settings.data && !isDirty) { setSaved(settings.data); setDraft(settings.data); }
  }, [settings.data, isDirty]);
  const save = async () => {
    if (!draft) return; setBusy(true); setError('');
    try { const result = { ...draft, ...await printSales.save(draft) }; setSaved(result); setDraft(result); client.setQueryData(['print-sales', 'settings'], result); }
    catch (e) { setError(errorMessage(e)); } finally { setBusy(false); }
  };
  return <div className="space-y-6 [&_button]:max-w-full [&_button]:whitespace-normal [&_.btn-md]:h-auto [&_.btn-md]:min-h-10">
    <p className="text-sm text-muted">
      {t(
        'printSales.helpOverview',
        'Configure production requirements for shared catalogue products. Customer prices, VAT, and payments always stay in native CRM invoices; choose manual lab fulfilment, an automated print-lab-connector/v1 sidecar, or both.'
      )}
    </p>
    {!enabled && <Notice>{t('printSales.closed', 'Print ordering is disabled. Turn it on again to finish open orders.')}</Notice>}
    {enabled && canSettings && !canConfigure && <Notice>{t('printSales.readOnly', 'You can view these print settings but cannot change them.')}</Notice>}

    {canSettings && (
      <div className="grid gap-4 md:grid-cols-2" aria-label={t('printSales.fulfilmentWorkflowsOverview', 'Fulfilment workflows overview')}>
        <div className="rounded-xl border border-line bg-panel p-4 flex items-start gap-3">
          <span className="inline-flex h-9 w-9 flex-shrink-0 items-center justify-center rounded-lg bg-inset text-body" aria-hidden="true">
            <Package className="w-5 h-5" />
          </span>
          <div className="space-y-1 min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h3 className="text-sm font-semibold text-heading">
                {t('printSales.manualWorkflowHeading', 'Manual print labs')}
              </h3>
              <Badge tone="neutral" appearance="outline">
                {t('printSales.savedWithSettings', 'Saved with settings')}
              </Badge>
            </div>
            <p className="text-xs text-muted">
              {t(
                'printSales.manualWorkflowSummary',
                'Download supplier packs and studio order sheets from each order, then place and track orders directly in your lab’s portal. Zero external servers or credentials required.'
              )}
            </p>
          </div>
        </div>
        <div className="rounded-xl border border-line bg-panel p-4 flex items-start gap-3">
          <span className="inline-flex h-9 w-9 flex-shrink-0 items-center justify-center rounded-lg bg-info-soft text-info-text" aria-hidden="true">
            <Plug className="w-5 h-5" />
          </span>
          <div className="space-y-1 min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h3 className="text-sm font-semibold text-heading">
                {t('printSales.apiWorkflowHeading', 'API connections (print-lab-connector/v1)')}
              </h3>
              <Badge tone={printLabApiEnabled ? 'info' : 'neutral'} dot={printLabApiEnabled}>
                {printLabApiEnabled
                  ? t('printSales.savedImmediately', 'Saved immediately')
                  : t('printSales.flagOffShort', 'Flag off')}
              </Badge>
            </div>
            <p className="text-xs text-muted">
              {t(
                'printSales.apiWorkflowSummary',
                'Connect a self-hosted HTTP sidecar for supplier quotes, explicit order release, and shipment tracking webhooks. Managed separately from draft settings.'
              )}
            </p>
          </div>
        </div>
      </div>
    )}

    {canSettings && settings.isPending && <Loading />}
    {settings.isError && <ErrorState size="inline" title={t('printSales.settingsFailed', 'Could not load print settings')} message={errorMessage(settings.error)} onRetry={() => { void settings.refetch(); }} retrying={settings.isFetching} />}
    {canSettings && draft && <fieldset disabled={!canConfigure || busy} className="min-w-0 space-y-6">
      <ManualLabsSection value={draft} onChange={setDraft} />
      <section className="rounded-xl border border-line bg-panel p-5 space-y-4">
        <DeliveryEditor value={draft} onChange={setDraft} />
        <label className="block text-sm font-medium text-body">{t('printSales.policy', 'Buyer policy and delivery information')}
          <textarea className="input mt-1.5 w-full h-auto min-h-28 font-normal" rows={4} maxLength={5000} value={draft.policy} onChange={e => setDraft({ ...draft, policy: e.target.value })} /></label>
      </section>
      <section className="space-y-4">
        {draft.profiles.map((p, n) => <div key={p.definition.id} className="space-y-2">
          <ProfileEditor value={p} products={draft.products || []} presets={draft.presets} manualLabs={draft.manualLabs} onChange={value => setDraft({ ...draft, profiles: draft.profiles.map((p, i) => i === n ? value : p) })} />
          <Button variant="ghost" size="sm" onClick={() => setDraft({ ...draft, profiles: draft.profiles.filter((_, i) => i !== n) })}>{t('printSales.removeProfile', 'Remove variant from future orders')}</Button>
        </div>)}
        <Button variant="secondary" disabled={draft.profiles.length >= 100} onClick={() => setDraft({ ...draft, profiles: [...draft.profiles, newProfile()] })}>{t('printSales.addProfile', 'Add print variant')}</Button>
      </section>
    </fieldset>}
    {isSuperAdmin && <ApiConnectionsSection
      enabled={printLabApiEnabled}
      canView={isSuperAdmin}
      canManageConnections={isSuperAdmin}
      canManageMappings={canManageMappings}
      profiles={draft?.profiles || []}
    />}
    {canOrders && <section className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-lg font-semibold text-heading">{t('printSales.orders', 'Print orders')}</h2>
        <Button
          variant="secondary"
          size="sm"
          isLoading={orders.isFetching}
          leftIcon={<RefreshCw className="w-4 h-4" />}
          onClick={() => { void orders.refetch(); }}
        >
          {t('printSales.refresh', 'Refresh')}
        </Button>
      </div>
      {orders.isPending && <Loading />}
      {orders.isError && <ErrorState size="inline" title={t('printSales.ordersFailed', 'Could not load print orders')} message={errorMessage(orders.error)} onRetry={() => { void orders.refetch(); }} retrying={orders.isFetching} />}
      {orders.isSuccess && !orders.data.length && <EmptyState size="inline" title={t('printSales.noOrders', 'No print orders yet')} description={t('printSales.noOrdersHelp', 'Enable ordering for an assigned customer’s gallery to receive an order.')} />}
      <div className="space-y-3">
        {orders.data?.map(o => <StudioOrder
          key={o.id}
          initial={o}
          connections={Array.isArray(connections.data) ? connections.data : []}
          printLabApiEnabled={printLabApiEnabled}
          isSuperAdmin={isSuperAdmin}
          onUpdated={() => { void orders.refetch(); }}
        />)}
      </div>
      <div className="flex gap-3"><Button variant="secondary" size="sm" disabled={!offset || orders.isFetching} onClick={() => setOffset(n => Math.max(0, n - 50))}>{t('common.previous', 'Previous')}</Button>
        <Button variant="secondary" size="sm" disabled={!orders.isSuccess || orders.data.length < 50 || orders.isFetching} onClick={() => setOffset(n => n + 50)}>{t('common.next', 'Next')}</Button></div>
    </section>}
    {error && <p role="alert" className="text-danger-text">{error}</p>}
    {canConfigure && <SettingsSaveBar isDirty={isDirty} isSaving={busy}
      onSave={save} onDiscard={() => setDraft(saved)} canSave={!!draft} />}
  </div>;
}
