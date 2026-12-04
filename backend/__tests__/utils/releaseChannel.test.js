/**
 * The build's release channel comes from the running code's own version
 * (backend/package.json): a `-beta.N` version is the beta line, anything else
 * is stable. Beta-only feature flags are unavailable on stable, whatever the
 * update feed (PICPEAK_RELEASE_CHANNEL) is set to.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const releaseChannel = require('../../src/utils/releaseChannel');

afterEach(() => {
  releaseChannel.setBuildChannelOverride('beta');
  delete process.env.PICPEAK_RELEASE_CHANNEL;
});

describe('channelFromVersion', () => {
  it.each([
    ['3.211.1-beta.0', 'beta'],
    ['3.211.1-beta.12', 'beta'],
    ['3.211.1', 'stable'],
    ['3.44.0', 'stable'],
    ['0.0.0', 'stable'],
    ['', 'stable'],
    [undefined, 'stable'],
    [null, 'stable'],
  ])('%p is %s', (version, channel) => {
    expect(releaseChannel.channelFromVersion(version)).toBe(channel);
  });
});

describe('getBuildChannel', () => {
  it('follows backend/package.json once the test override is cleared', () => {
    releaseChannel.setBuildChannelOverride(null);
    const { version } = require('../../package.json');
    expect(releaseChannel.getBuildChannel()).toBe(releaseChannel.channelFromVersion(version));
  });

  it('a stable version stays stable whatever PICPEAK_RELEASE_CHANNEL says', () => {
    jest.isolateModules(() => {
      jest.doMock('../../package.json', () => ({ version: '3.211.1' }));
      const fresh = require('../../src/utils/releaseChannel');
      fresh.setBuildChannelOverride(null);
      process.env.PICPEAK_RELEASE_CHANNEL = 'beta';
      expect(fresh.getBuildChannel()).toBe('stable');
      expect(fresh.isFlagAvailable('photoEditor')).toBe(false);
    });
    jest.dontMock('../../package.json');
  });

  it('a beta version is beta whatever PICPEAK_RELEASE_CHANNEL says', () => {
    jest.isolateModules(() => {
      jest.doMock('../../package.json', () => ({ version: '3.211.1-beta.0' }));
      const fresh = require('../../src/utils/releaseChannel');
      fresh.setBuildChannelOverride(null);
      process.env.PICPEAK_RELEASE_CHANNEL = 'stable';
      expect(fresh.getBuildChannel()).toBe('beta');
    });
    jest.dontMock('../../package.json');
  });

  it('the test override wins and survives a module registry reset', () => {
    releaseChannel.setBuildChannelOverride('stable');
    jest.isolateModules(() => {
      expect(require('../../src/utils/releaseChannel').getBuildChannel()).toBe('stable');
    });
  });

  it('refuses an override outside the test environment', () => {
    const env = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    try {
      expect(() => releaseChannel.setBuildChannelOverride('beta')).toThrow();
    } finally {
      process.env.NODE_ENV = env;
    }
  });
});

describe('the channel stamped into the image', () => {
  // The image build writes BUILD_CHANNEL from the branch or tag it was cut
  // from. During a promotion stable carries main's -beta.N version, so the
  // stamp has to win over the version.
  let dir;
  const freshWith = (version, stamp) => {
    let channel;
    jest.isolateModules(() => {
      jest.doMock('../../package.json', () => ({ version }));
      const fresh = require('../../src/utils/releaseChannel');
      fresh.setBuildChannelOverride(null);
      if (stamp !== undefined) fs.writeFileSync(path.join(dir, 'BUILD_CHANNEL'), stamp);
      fresh.setBuildChannelFileForTests(path.join(dir, 'BUILD_CHANNEL'));
      channel = fresh.getBuildChannel();
      fresh.setBuildChannelFileForTests(null);
    });
    jest.dontMock('../../package.json');
    return channel;
  };
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'picpeak-channel-')); });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('a stable stamp wins over a -beta version (stable during a promotion)', () => {
    expect(freshWith('3.211.1-beta.0', 'stable\n')).toBe('stable');
  });

  it('a beta stamp is beta', () => {
    expect(freshWith('3.211.1', 'beta')).toBe('beta');
  });

  it('an unreadable stamp fails closed to stable', () => {
    expect(freshWith('3.211.1-beta.0', 'nightly')).toBe('stable');
    expect(freshWith('3.211.1-beta.0', '')).toBe('stable');
  });

  it('without a stamp (dev, tests, source installs) the version decides', () => {
    expect(freshWith('3.211.1-beta.0')).toBe('beta');
    expect(freshWith('3.211.1')).toBe('stable');
  });

  it('reads /app/BUILD_CHANNEL, next to package.json, by default', () => {
    expect(releaseChannel.BUILD_CHANNEL_FILE).toBe(path.resolve(__dirname, '../../BUILD_CHANNEL'));
  });
});

describe('beta-only feature flags', () => {
  it('declares the photo editor and the website builder', () => {
    expect([...releaseChannel.BETA_ONLY_FLAGS].sort()).toEqual(['photoEditor', 'websiteBuilder']);
  });

  it('are unavailable on stable and available on beta; other flags always are', () => {
    releaseChannel.setBuildChannelOverride('stable');
    expect(releaseChannel.isFlagAvailable('photoEditor')).toBe(false);
    expect(releaseChannel.isFlagAvailable('websiteBuilder')).toBe(false);
    expect(releaseChannel.isFlagAvailable('quotes')).toBe(true);
    expect(releaseChannel.unavailableFlags()).toEqual(['photoEditor', 'websiteBuilder']);

    releaseChannel.setBuildChannelOverride('beta');
    expect(releaseChannel.isFlagAvailable('photoEditor')).toBe(true);
    expect(releaseChannel.isFlagAvailable('websiteBuilder')).toBe(true);
    expect(releaseChannel.unavailableFlags()).toEqual([]);
  });
});

describe('updateCheckService.getCurrentChannel', () => {
  it('reads the version with the same rule, the env only picks the update feed', () => {
    const { getCurrentChannel } = require('../../src/services/updateCheckService');
    expect(getCurrentChannel('3.211.1-beta.0')).toBe('beta');
    expect(getCurrentChannel('3.211.1')).toBe('stable');
    process.env.PICPEAK_RELEASE_CHANNEL = 'beta';
    expect(getCurrentChannel('3.211.1')).toBe('beta');
  });
});
