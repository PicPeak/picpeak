import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import catalog from './usageFeatures.v7.json';

/** Local, static disclosure: opening it never contacts the collector. */
export function UsageCatalog() {
  const { t } = useTranslation();
  const [search, setSearch] = useState('');
  const entries = Object.entries(catalog.features).filter(([key]) =>
    `${key} ${t(`productUsage.catalog.${key}.name`)}`.toLowerCase().includes(search.toLowerCase()));
  return (
    <details className="rounded border border-line p-3">
      <summary className="cursor-pointer font-semibold">{t('productUsage.catalogTitle')}</summary>
      <p className="my-3 text-sm">{t('productUsage.catalogExplanation')}</p>
      <section className="my-3 space-y-2 text-sm">
        <h4 className="font-semibold">{t('productUsage.inventoryTitle')}</h4>
        <p>{t('productUsage.inventoryExplanation')}</p>
        {Object.keys(catalog.inventory).map((key) => <p key={key}>
          <strong>{t(`productUsage.inventory.${key}.name`)}</strong>: {t(`productUsage.inventory.${key}.description`)}
        </p>)}
      </section>
      <section className="my-3 space-y-2 text-sm">
        <h4 className="font-semibold">{t('productUsage.activityTitle')}</h4>
        <p>{t('productUsage.activityExplanation')}</p>
        {Object.keys(catalog.activity).map((key) => <p key={key}>
          <strong>{t(`productUsage.activity.${key}.name`)}</strong>: {t(`productUsage.activity.${key}.description`)}
        </p>)}
      </section>
      <section className="my-3 space-y-2 text-sm">
        <h4 className="font-semibold">{t('productUsage.listsTitle')}</h4>
        {(['websiteBlocks', 'projectParts'] as const).map((key) => <p key={key}>
          <strong>{t(`productUsage.${key}.name`)}</strong>: {t(`productUsage.${key}.description`)}
        </p>)}
        <p><strong>{t('productUsage.recentUseLabel')}</strong>: {t('productUsage.recentUse')}</p>
      </section>
      <label className="block text-sm">
        {t('productUsage.catalogSearch')}
        <input type="search" value={search} onChange={(e) => setSearch(e.target.value)}
          className="my-2 w-full rounded border border-line-strong bg-panel p-2" />
      </label>
      <div className="max-h-96 space-y-3 overflow-y-auto" tabIndex={0}>
        {entries.map(([key, definition]) => (
          <section key={key} className="border-t border-line pt-2">
            <h4 className="font-semibold">{t(`productUsage.catalog.${key}.name`)}</h4>
            <p className="text-xs"><code>{key}</code> · {definition.since}</p>
            <p className="text-sm">{t(definition.configuration === 'builtin' ? 'productUsage.builtinLabel' : definition.configuration === 'flag' || definition.configuration === 'capability' ? 'productUsage.enabledLabel' : 'productUsage.configuredLabel')}: {t(`productUsage.catalog.${key}.configured`)}</p>
            <p className="text-sm">{definition.used
              ? `${t('productUsage.usedLabel')}: ${t(`productUsage.catalog.${key}.used`)}`
              : t('productUsage.configurationOnly')}</p>
          </section>
        ))}
        {!entries.length && <p>{t('productUsage.catalogEmpty')}</p>}
      </div>
    </details>
  );
}
