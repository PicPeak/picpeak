import React, { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { SHORTCUTS, type KeyToken } from './editorState';

type LayoutMap = { get(code: string): string | undefined };

/**
 * What the keys in Lightroom's places type on this keyboard, where the
 * browser can tell (the Keyboard API); elsewhere the US label stands.
 */
function useLayoutLabels(): LayoutMap | null {
  const [layout, setLayout] = useState<LayoutMap | null>(null);
  useEffect(() => {
    let live = true;
    const keyboard = (navigator as Navigator & { keyboard?: { getLayoutMap?: () => Promise<LayoutMap> } }).keyboard;
    keyboard?.getLayoutMap?.().then((map) => { if (live) setLayout(map); }).catch(() => {});
    return () => { live = false; };
  }, []);
  return layout;
}

const labelOf = (token: KeyToken, layout: LayoutMap | null) => (
  typeof token === 'string' ? token : (layout?.get(token.code) || token.label).toUpperCase()
);

/** The editor's keyboard shortcuts (issue 2619), each with every way to give it. */
export const ShortcutsHelp: React.FC = () => {
  const { t } = useTranslation();
  const layout = useLayoutLabels();
  const title = t('photoEditor.actions.shortcuts', 'Keyboard shortcuts');
  return (
    <div className="absolute right-4 top-4 z-10 max-h-[calc(100%-2rem)] w-80 overflow-y-auto rounded-xl border border-line bg-panel p-4 shadow-large" role="region" aria-label={title}>
      <h3 className="mb-2 text-sm font-medium text-heading">{title}</h3>
      <dl className="space-y-1.5 text-xs">
        {SHORTCUTS.map(({ keys, command }) => (
          <div key={command} className="flex items-center justify-between gap-3">
            <dt className="text-body">{t(`photoEditor.shortcuts.${command}`)}</dt>
            <dd className="flex flex-wrap justify-end gap-x-2 gap-y-1">
              {keys.map((combination) => {
                const labels = combination.map((token) => labelOf(token, layout));
                return (
                  <span key={labels.join('+')} className="flex gap-1">
                    {labels.map((label) => <kbd key={label} className="rounded border border-line-strong bg-inset px-1.5 py-0.5 font-mono text-heading">{label}</kbd>)}
                  </span>
                );
              })}
            </dd>
          </div>
        ))}
      </dl>
    </div>
  );
};
