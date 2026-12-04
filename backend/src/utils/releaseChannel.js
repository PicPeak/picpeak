/**
 * The release channel of the running build, and the features only the beta
 * channel offers.
 *
 * The channel is read from the code's own version (backend/package.json):
 * `X.Y.Z-beta.N` is the beta line (main), anything else is stable. Stable is
 * promoted by taking main's tree wholesale, so a feature that must not ship
 * on stable yet is gated here, in the code, by the version release-please
 * writes on each branch.
 *
 * PICPEAK_RELEASE_CHANNEL is deliberately not read: it only picks which
 * update feed updateCheckService follows, and a stable image must not unlock
 * beta features through it.
 */
const OVERRIDE = Symbol.for('picpeak.buildChannelOverride');

/** Feature flags the stable channel does not offer yet. */
const BETA_ONLY_FLAGS = Object.freeze(['photoEditor', 'websiteBuilder']);

/** 'beta' for a `-beta.N` version, 'stable' for anything else. */
function channelFromVersion(version) {
  return typeof version === 'string' && /-beta\.\d+/.test(version) ? 'beta' : 'stable';
}

function getBuildChannel() {
  const override = globalThis[OVERRIDE];
  if (override) return override;
  let version;
  try {
    ({ version } = require('../../package.json'));
  } catch {
    version = undefined;
  }
  return channelFromVersion(version);
}

/**
 * Tests only: pin the channel ('beta' | 'stable'), or null to read the
 * version again. Kept on globalThis so it survives jest.resetModules().
 */
function setBuildChannelOverride(channel) {
  if (process.env.NODE_ENV !== 'test') throw new Error('The build channel can only be overridden in tests');
  if (channel !== null && channel !== 'beta' && channel !== 'stable') throw new Error(`Unknown channel: ${channel}`);
  globalThis[OVERRIDE] = channel;
}

function isFlagAvailable(key) {
  return !BETA_ONLY_FLAGS.includes(key) || getBuildChannel() === 'beta';
}

/** The flags this build does not offer, in BETA_ONLY_FLAGS order. */
function unavailableFlags() {
  return BETA_ONLY_FLAGS.filter((key) => !isFlagAvailable(key));
}

module.exports = {
  BETA_ONLY_FLAGS, channelFromVersion, getBuildChannel, setBuildChannelOverride, isFlagAvailable, unavailableFlags,
};
