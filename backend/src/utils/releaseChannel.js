/**
 * The release channel of the running build, and the features only the beta
 * channel offers.
 *
 * Stable is promoted by taking main's tree wholesale, so a feature that must
 * not ship on stable yet is gated here, in the code:
 *
 *   1. A published image carries the channel of the branch or tag it was
 *      built from in /app/BUILD_CHANNEL (.github/scripts/build-channel.sh,
 *      written by backend/Dockerfile and Dockerfile.aio). It wins: during a
 *      promotion the stable branch still carries main's -beta.N version, and
 *      its images go out as :stable/:latest at once. A file that says
 *      neither 'beta' nor 'stable' counts as stable.
 *   2. Without it (dev, tests, source installs), the code's own version
 *      (backend/package.json): `X.Y.Z-beta.N` is beta, anything else stable.
 *
 * PICPEAK_RELEASE_CHANNEL is deliberately not read: it only picks which
 * update feed updateCheckService follows, and a stable image must not unlock
 * beta features through it.
 */
const fs = require('fs');
const path = require('path');

const OVERRIDE = Symbol.for('picpeak.buildChannelOverride');
const BUILD_CHANNEL_FILE = path.resolve(__dirname, '../../BUILD_CHANNEL');
let stampFile = BUILD_CHANNEL_FILE;
let stampCache; // { file, channel } — the image's file never changes at runtime

/** Feature flags the stable channel does not offer yet. */
const BETA_ONLY_FLAGS = Object.freeze(['photoEditor', 'websiteBuilder']);

/** 'beta' for a `-beta.N` version, 'stable' for anything else. */
function channelFromVersion(version) {
  return typeof version === 'string' && /-beta\.\d+/.test(version) ? 'beta' : 'stable';
}

/** The stamped channel, or null when the build has no stamp. */
function stampedChannel() {
  if (stampCache && stampCache.file === stampFile) return stampCache.channel;
  let channel = null;
  try {
    const text = fs.readFileSync(stampFile, 'utf8').trim();
    channel = text === 'beta' ? 'beta' : 'stable';
  } catch (err) {
    if (err.code !== 'ENOENT') channel = 'stable';
  }
  stampCache = { file: stampFile, channel };
  return channel;
}

function getBuildChannel() {
  const override = globalThis[OVERRIDE];
  if (override) return override;
  const stamped = stampedChannel();
  if (stamped) return stamped;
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

/** Tests only: read the stamp from another path, or null for the default. */
function setBuildChannelFileForTests(file) {
  if (process.env.NODE_ENV !== 'test') throw new Error('The build channel file can only be moved in tests');
  stampFile = file || BUILD_CHANNEL_FILE;
  stampCache = undefined;
}

function isFlagAvailable(key) {
  return !BETA_ONLY_FLAGS.includes(key) || getBuildChannel() === 'beta';
}

/** The flags this build does not offer, in BETA_ONLY_FLAGS order. */
function unavailableFlags() {
  return BETA_ONLY_FLAGS.filter((key) => !isFlagAvailable(key));
}

module.exports = {
  BETA_ONLY_FLAGS, BUILD_CHANNEL_FILE, channelFromVersion, getBuildChannel, setBuildChannelOverride,
  setBuildChannelFileForTests, isFlagAvailable, unavailableFlags,
};
