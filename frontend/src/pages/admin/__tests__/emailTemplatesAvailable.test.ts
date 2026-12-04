/**
 * Templates of a feature this build does not offer (the website builder's
 * contact mails on a stable build, migration 382) are not listed at all;
 * templates of a feature that is merely switched off stay listed.
 */
import { describe, expect, it } from 'vitest';

import { availableTemplates } from '../EmailConfigPage';

const templates = [
  { template_key: 'gallery_created', feature_flag: null },
  { template_key: 'quote_sent', feature_flag: 'quotes' },
  { template_key: 'website_contact_admin', feature_flag: 'websiteBuilder' },
];

describe('availableTemplates', () => {
  it('drops the templates of unavailable features', () => {
    const keys = availableTemplates(templates, (key) => key !== 'websiteBuilder').map((t) => t.template_key);
    expect(keys).toEqual(['gallery_created', 'quote_sent']);
  });

  it('keeps every template when everything is available', () => {
    expect(availableTemplates(templates, () => true)).toHaveLength(3);
  });
});
