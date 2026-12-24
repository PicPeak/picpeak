import type { TFunction } from 'i18next';

/**
 * Default German names originally seeded by migration 107_crm_consolidated.js
 * for the first 12 system contract blocks. `contract_blocks.name` is a single
 * unlocalized column, so the admin UI translates the display label when the
 * row is still an unmodified system block and preserves any custom rename.
 */
const SEEDED_SYSTEM_BLOCK_DE_NAMES: Record<string, string> = {
  basics_service: 'Vertragsgegenstand (Foto-/Videoauftrag)',
  image_rights_private: 'Bildrechte – privater Gebrauch',
  image_rights_commercial: 'Bildrechte – kommerzielle Nutzung',
  model_release_private: 'Modelvertrag / Persönlichkeitsrecht – privat',
  model_release_commercial: 'Modelvertrag – kommerziell',
  model_release_minors: 'Aufnahmen von Minderjährigen',
  dsgvo_data_protection: 'Datenschutz (DSGVO)',
  payment_terms_reference: 'Zahlungsbedingungen (Verweis)',
  cancellation_tiered: 'Stornierungsregelung (gestaffelt)',
  nda_mutual: 'Vertraulichkeit (beidseitig)',
  closing_jurisdiction_ch: 'Schlussbestimmungen (Schweizer Recht)',
  closing_jurisdiction_de: 'Schlussbestimmungen (Deutsches Recht)',
};

export interface ContractBlockLabelInput {
  slug?: string | null;
  name: string;
  isSystem?: boolean;
}

export function displayContractBlockName(t: TFunction, block: ContractBlockLabelInput): string {
  if (!block.isSystem || !block.slug) return block.name;
  const seeded = SEEDED_SYSTEM_BLOCK_DE_NAMES[block.slug];
  if (!seeded || block.name !== seeded) return block.name;
  return t(`contracts.blocks.systemNames.${block.slug}`, block.name) as string;
}
