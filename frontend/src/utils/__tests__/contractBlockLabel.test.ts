import { describe, expect, it } from 'vitest';
import type { TFunction } from 'i18next';
import en from '../../i18n/locales/en.json';
import de from '../../i18n/locales/de.json';
import { displayContractBlockName } from '../contractBlockLabel';

const makeTranslator = (table: Record<string, string>) =>
  ((key: string, fallback?: string) => {
    const slug = key.replace(/^contracts\.blocks\.systemNames\./, '');
    return table[slug] ?? fallback ?? key;
  }) as unknown as TFunction;

describe('displayContractBlockName', () => {
  const tEn = makeTranslator(en.contracts.blocks.systemNames);
  const tDe = makeTranslator(de.contracts.blocks.systemNames);

  it('translates all 12 unmodified migration-107 system blocks in English and keeps German exact', () => {
    const enNames = en.contracts.blocks.systemNames as Record<string, string>;
    const deNames = de.contracts.blocks.systemNames as Record<string, string>;
    expect(Object.keys(enNames).sort()).toEqual(Object.keys(deNames).sort());
    expect(Object.keys(enNames)).toHaveLength(12);

    for (const [slug, deName] of Object.entries(deNames)) {
      const block = { slug, name: deName, isSystem: true };
      expect(displayContractBlockName(tEn, block)).toBe(enNames[slug]);
      expect(displayContractBlockName(tDe, block)).toBe(deName);
    }
  });

  it('preserves custom admin renames on system blocks', () => {
    expect(displayContractBlockName(tEn, {
      slug: 'basics_service',
      name: 'Wedding Coverage Scope',
      isSystem: true,
    })).toBe('Wedding Coverage Scope');
  });

  it('leaves non-system blocks and English-seeded regional blocks untouched', () => {
    expect(displayContractBlockName(tEn, {
      slug: 'basics_service',
      name: 'Vertragsgegenstand (Foto-/Videoauftrag)',
      isSystem: false,
    })).toBe('Vertragsgegenstand (Foto-/Videoauftrag)');

    expect(displayContractBlockName(tEn, {
      slug: 'closing_jurisdiction_ie',
      name: 'Closing provisions (Irish law)',
      isSystem: true,
    })).toBe('Closing provisions (Irish law)');
  });
});
