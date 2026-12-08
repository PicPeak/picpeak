"use strict";

// Vendored byte-identical in PicPeak. Existing wire versions stay immutable;
// every expansion requires explicit consent to its own version.
const CATALOG = require("./features.v7.json");
const CATALOGS = { "usage.v2": require("./features.v2.json"), "usage.v3": require("./features.v3.json"), "usage.v4": require("./features.v4.json"), "usage.v5": require("./features.v5.json"), "usage.v6": require("./features.v6.json"), "usage.v7": CATALOG };
const CONSENT_VERSIONS = { "usage.v1": "usage-consent.v1", "usage.v2": "usage-consent.v2", "usage.v3": "usage-consent.v3", "usage.v4": "usage-consent.v4", "usage.v5": "usage-consent.v5", "usage.v6": "usage-consent.v6", "usage.v7": "usage-consent.v7" };
const CURRENT_SCHEMA_VERSION = "usage.v7";
const CURRENT_CONSENT_VERSION = CONSENT_VERSIONS[CURRENT_SCHEMA_VERSION];
const schemaForConsent = (consent) => Object.keys(CONSENT_VERSIONS).find((version) => CONSENT_VERSIONS[version] === consent);
const schemaRank = (version) => Object.keys(CONSENT_VERSIONS).indexOf(version);
// The usage.v3–v6 inventory. From usage.v7 on, each catalog lists its own
// inventory and activity totals; earlier versions never change.
const INVENTORY_KEYS = ["galleries", "photos"];
const inventoryKeysFor = (version) => CATALOGS[version] && schemaRank(version) >= schemaRank("usage.v7")
  ? Object.keys(CATALOGS[version].inventory)
  : ["usage.v3", "usage.v4", "usage.v5", "usage.v6"].includes(version) ? INVENTORY_KEYS : [];
const activityKeysFor = (version) => Object.keys(CATALOGS[version]?.activity || {});
// At the collector's 100,000-reporter limit, sums remain safe JS integers.
const MAX_INVENTORY_COUNT = 1000000000;
const LEGACY_FEATURE_KEYS = [
  "crm", "crm_quotes", "crm_invoices", "crm_contracts", "crm_projects",
  "crm_calendar", "crm_hours", "customer_portal", "accounting", "workflows",
  "newsletters", "face_recognition", "custom_css", "oauth", "smtp",
  "whatsapp", "backup", "s3_storage", "share_mounts",
];
const FEATURE_KEYS = Object.keys(CATALOG.features);
// Historical questions remain independently visible after a newer schema
// stops asking them. Never rename or invert a retained report's values.
const ALL_FEATURES = Object.assign({}, ...Object.values(CATALOGS).map(c => c.features));
const ALL_FEATURE_KEYS = Object.keys(ALL_FEATURES);
const LAYOUTS = ["grid", "masonry", "carousel", "timeline", "mosaic", "gallery-premium", "gallery-story", "other"];
const LAYOUTS_V7 = ["grid", "masonry", "carousel", "timeline", "mosaic", "gallery-premium", "gallery-story", "gallery-folio", "other"];
const layoutsFor = (version) => schemaRank(version) >= schemaRank("usage.v7") ? LAYOUTS_V7 : LAYOUTS;
// Fixed enums: which kinds are in use, never how many or where.
const WEBSITE_BLOCKS = CATALOGS["usage.v7"].website_blocks.values;
const PROJECT_PARTS = CATALOGS["usage.v7"].project_parts.values;
const ALL_INVENTORY_KEYS = [...new Set(Object.keys(CONSENT_VERSIONS).flatMap(inventoryKeysFor))];
const ALL_ACTIVITY_KEYS = [...new Set(Object.keys(CONSENT_VERSIONS).flatMap(activityKeysFor))];
const object = (properties, required = Object.keys(properties)) => ({
  type: "object", additionalProperties: false, properties, required,
});
const uuid = { type: "string", pattern: "^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$" };
const hash = { type: "string", pattern: "^[0-9a-f]{64}$" };
const timestamp = { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}\\.\\d{3}Z$" };
const text = (maxLength, minLength = 1) => ({ type: "string", minLength, maxLength });
const boolean = { type: "boolean" };
const featureKeysFor = (version = CURRENT_SCHEMA_VERSION) =>
  version === "usage.v1" ? LEGACY_FEATURE_KEYS : Object.keys(CATALOGS[version]?.features || {});
const observesUse = (key, version = CURRENT_SCHEMA_VERSION) =>
  version === "usage.v1" || CATALOGS[version]?.features[key]?.measurement === "configuration_and_use";
// usage.v7+: every use signal also says whether it was seen in the last 30 days.
const observesRecentUse = (key, version = CURRENT_SCHEMA_VERSION) =>
  Boolean(CATALOGS[version]?.recent_use) && observesUse(key, version);
const emptyFeatures = (version = CURRENT_SCHEMA_VERSION) => Object.fromEntries(
  featureKeysFor(version).map(key => [key, {
    configured: false, ...(observesUse(key, version) ? { used: false } : {}),
    ...(observesRecentUse(key, version) ? { used_30d: false } : {}),
  }])
);
const count = { type: "integer", minimum: 0, maximum: MAX_INVENTORY_COUNT };
const report = (version) => object({
  picpeak_version: { type: "string", maxLength: 48, pattern: "^\\d+\\.\\d+\\.\\d+(?:-(?:alpha|beta|rc)\\.\\d+)?$" },
  report_date: { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}$" },
  generated_at: timestamp,
  features: object(Object.fromEntries(featureKeysFor(version).map(key => [
    key, object({ configured: boolean, ...(observesUse(key, version) ? { used: boolean } : {}),
      ...(observesRecentUse(key, version) ? { used_30d: boolean } : {}) })
  ]))),
  gallery_layouts: { type: "array", uniqueItems: true, maxItems: layoutsFor(version).length, items: { enum: layoutsFor(version) } },
  ...(inventoryKeysFor(version).length ? { inventory: object(Object.fromEntries(inventoryKeysFor(version).map(key => [key,
    { type: "integer", minimum: 0, maximum: MAX_INVENTORY_COUNT }
  ]))) } : {}),
  ...(activityKeysFor(version).length ? { activity: object(Object.fromEntries(activityKeysFor(version).map(key => [key, count]))) } : {}),
  ...(CATALOGS[version]?.website_blocks ? { website_blocks: { type: "array", uniqueItems: true, maxItems: WEBSITE_BLOCKS.length, items: { enum: WEBSITE_BLOCKS } } } : {}),
  ...(CATALOGS[version]?.project_parts ? { project_parts: { type: "array", uniqueItems: true, maxItems: PROJECT_PARTS.length, items: { enum: PROJECT_PARTS } } } : {}),
});
const feedback = object({
  feedback_id: uuid, kind: { enum: ["feedback", "feature_request", "testimonial"] },
  title: text(120), body: text(4000), name: text(80, 0),
  allow_public: boolean, allow_marketing: boolean,
});
const makePayloads = (version) => ({
  register: object({ consent_version: { const: CONSENT_VERSIONS[version] } }),
  report: report(version),
  delete: object({}), feedback,
  vote: object({ feedback_id: uuid, voted: boolean }),
  session: object({}),
  ...(version !== "usage.v1" ? { consent: object({ consent_version: { const: CONSENT_VERSIONS[version] } }) } : {}),
});
const payloadsByVersion = Object.fromEntries(Object.keys(CONSENT_VERSIONS).map(version => [version, makePayloads(version)]));
const envelopeSchemas = Object.fromEntries(Object.entries(payloadsByVersion).map(([version, actions]) => [version, {
  $schema: "http://json-schema.org/draft-07/schema#",
  $id: `https://usage.picpeak.app/schema/${version}.json`,
  title: `PicPeak ${version} signed envelope`,
  description: "Only report.payload is automatic feature telemetry. Other actions are explicit participant operations. See /transparency for field semantics and retention.",
  ...object({
    packet: { oneOf: Object.entries(actions).map(([action, payload]) => object({
      schema_version: { const: version },
      installation_id: hash, packet_id: uuid,
      sequence: { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER },
      action: { const: action }, payload,
    })) },
    public_key: { type: "string", minLength: 59, maxLength: 59, pattern: "^[A-Za-z0-9_-]+$" },
    issued_at: timestamp, nonce: uuid,
    signature: { type: "string", minLength: 86, maxLength: 86, pattern: "^[A-Za-z0-9_-]+$" },
  }),
}]));
const envelopeSchema = envelopeSchemas[CURRENT_SCHEMA_VERSION];
const payloads = payloadsByVersion[CURRENT_SCHEMA_VERSION];
// Writers retain their immutable, complete contracts. The receiver accepts
// missing measurements from older/partial reporters, without expanding any
// version's allowlist or changing the signed object. Null also means unknown.
const nullable = (schema) => ({ anyOf: [schema, { type: "null" }] });
const ingressEnvelopeSchemas = Object.fromEntries(Object.entries(envelopeSchemas).map(([version, source]) => {
  const schema = structuredClone(source);
  schema.$id = `https://usage.picpeak.app/schema/ingress/${version}.json`;
  schema.title = `PicPeak ${version} compatible report reception`;
  const payload = schema.properties.packet.oneOf.find(p => p.properties.action.const === "report").properties.payload;
  payload.required = ["report_date", "generated_at"];
  const features = payload.properties.features;
  features.required = [];
  for (const signal of Object.values(features.properties)) {
    signal.required = [];
    for (const key of Object.keys(signal.properties)) signal.properties[key] = nullable(signal.properties[key]);
  }
  for (const key of Object.keys(features.properties)) features.properties[key] = nullable(features.properties[key]);
  for (const block of ["inventory", "activity"]) {
    if (!payload.properties[block]) continue;
    const totals = payload.properties[block];
    totals.required = [];
    for (const key of Object.keys(totals.properties)) totals.properties[key] = nullable(totals.properties[key]);
  }
  for (const key of ["picpeak_version", "features", "gallery_layouts", "inventory", "activity", "website_blocks", "project_parts"])
    if (payload.properties[key]) payload.properties[key] = nullable(payload.properties[key]);
  return [version, schema];
}));
module.exports = {
  FEATURE_KEYS, ALL_FEATURES, ALL_FEATURE_KEYS, LEGACY_FEATURE_KEYS, LAYOUTS, CATALOG, CATALOGS, CONSENT_VERSIONS,
  schemaForConsent, schemaRank, INVENTORY_KEYS, MAX_INVENTORY_COUNT, CURRENT_SCHEMA_VERSION,
  CURRENT_CONSENT_VERSION, featureKeysFor, observesUse, observesRecentUse, emptyFeatures,
  inventoryKeysFor, activityKeysFor, ALL_INVENTORY_KEYS, ALL_ACTIVITY_KEYS, layoutsFor, LAYOUTS_V7,
  WEBSITE_BLOCKS, PROJECT_PARTS,
  envelopeSchema, envelopeSchemas, ingressEnvelopeSchemas, payloads, payloadsByVersion,
};
