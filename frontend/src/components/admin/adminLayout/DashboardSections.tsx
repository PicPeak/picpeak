/**
 * Lays an ordered list of dashboard items out in rows. Neighbours of one kind
 * share a row (see DashboardLane), so any order gives a tidy page and the
 * built-in order gives the dashboard as it always was. The dashboard and its
 * editor both use it: what is arranged is what is shown.
 */
import React from 'react';
import { useTranslation } from 'react-i18next';
import type { DashboardItem } from './dashboardItems';

type Render = (item: DashboardItem) => React.ReactNode;

/** Split into runs of neighbours for which `kindOf` agrees. */
function runs(items: DashboardItem[], kindOf: (item: DashboardItem) => string): { kind: string; items: DashboardItem[] }[] {
  const out: { kind: string; items: DashboardItem[] }[] = [];
  for (const item of items) {
    const kind = kindOf(item);
    const last = out[out.length - 1];
    if (last?.kind === kind) last.items.push(item);
    else out.push({ kind, items: [item] });
  }
  return out;
}

const KIND: Record<DashboardItem['lane'], string> = {
  stat: 'stats', wide: 'wide', main: 'columns', side: 'columns', 'crm-tile': 'crm', 'crm-block': 'crm',
};

/** `main` and `side` items next to each other; one kind alone takes the full width. */
const Columns: React.FC<{ items: DashboardItem[]; renderItem: Render }> = ({ items, renderItem }) => {
  const lanes = [...new Set(items.map((item) => item.lane))];
  // On a phone the columns dissolve and the items follow the admin's order.
  const cell = (item: DashboardItem) => (
    <div key={item.id} style={{ order: items.indexOf(item) }} className={`grid min-w-0 ${item.lane === 'side' ? 'lg:last:flex-1' : ''}`}>
      {renderItem(item)}
    </div>
  );
  if (lanes.length === 1) return <div className="flex flex-col gap-6">{items.map(cell)}</div>;
  return (
    <div className="flex flex-col gap-6 lg:grid lg:grid-cols-3">
      {lanes.map((lane) => (
        <div key={lane} className={`contents lg:flex lg:flex-col lg:gap-6 lg:min-w-0 ${lane === 'main' ? 'lg:col-span-2' : ''}`}>
          {items.filter((item) => item.lane === lane).map(cell)}
        </div>
      ))}
    </div>
  );
};

const Each: React.FC<{ items: DashboardItem[]; renderItem: Render }> = ({ items, renderItem }) => (
  <>{items.map((item) => <React.Fragment key={item.id}>{renderItem(item)}</React.Fragment>)}</>
);

/** A run of CRM items; the first one on the page carries the heading. */
export const CrmSection: React.FC<{ items: DashboardItem[]; heading: boolean; renderItem: Render }> = ({ items, heading, renderItem }) => {
  const { t } = useTranslation();
  return (
    <section className="space-y-5">
      {heading && <h2 className="text-xl font-bold text-heading">{t('crmOverview.title', 'CRM overview')}</h2>}
      {runs(items, (item) => item.lane).map((run) => (
        run.kind === 'crm-tile'
          ? (
            <div key={run.items[0].id} className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-3">
              <Each items={run.items} renderItem={renderItem} />
            </div>
          )
          : <Each key={run.items[0].id} items={run.items} renderItem={renderItem} />
      ))}
    </section>
  );
};

interface DashboardSectionsProps {
  items: DashboardItem[];
  renderItem: Render;
  /** Renders a run of CRM items whole; they share one request. */
  renderCrm?: (items: DashboardItem[], heading: boolean) => React.ReactNode;
}

export const DashboardSections: React.FC<DashboardSectionsProps> = ({ items, renderItem, renderCrm }) => {
  const sections = runs(items, (item) => (item.lane === 'wide' ? item.id : KIND[item.lane]));
  const firstCrm = sections.find((run) => run.kind === 'crm');
  return (
    <div className="flex flex-col gap-8">
      {sections.map((run) => {
        const key = run.items[0].id;
        if (run.kind === 'stats') {
          return (
            <div key={key} className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-6">
              <Each items={run.items} renderItem={renderItem} />
            </div>
          );
        }
        if (run.kind === 'columns') return <Columns key={key} items={run.items} renderItem={renderItem} />;
        if (run.kind === 'crm') {
          const heading = run === firstCrm;
          return renderCrm
            ? <React.Fragment key={key}>{renderCrm(run.items, heading)}</React.Fragment>
            : <CrmSection key={key} items={run.items} heading={heading} renderItem={renderItem} />;
        }
        return <Each key={key} items={run.items} renderItem={renderItem} />;
      })}
    </div>
  );
};
