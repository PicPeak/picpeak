/**
 * Every published image that runs the backend carries the channel of the
 * branch or tag it was built from in /app/BUILD_CHANNEL (read by
 * src/utils/releaseChannel.js). During a promotion the stable branch carries
 * main's -beta.N version, and its images are published as :stable/:latest at
 * once, so the version alone would unlock the beta-only features there.
 */
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const yaml = require('js-yaml');

const ROOT = path.resolve(__dirname, '../../..');
const read = (file) => fs.readFileSync(path.join(ROOT, file), 'utf8');
const SCRIPT = path.join(ROOT, '.github/scripts/build-channel.sh');

const channelFor = (event, ref, baseRef = '') => execFileSync('bash', [SCRIPT], {
  env: { PATH: process.env.PATH, EVENT_NAME: event, REF: ref, BASE_REF: baseRef },
  encoding: 'utf8',
}).trim();

describe('build-channel.sh', () => {
  it.each([
    ['push', 'refs/heads/stable', '', 'stable'],
    ['push', 'refs/heads/main', '', 'beta'],
    ['push', 'refs/tags/v3.211.1', '', 'stable'],
    ['push', 'refs/tags/v3.211.1-beta.0', '', 'beta'],
    ['release', 'refs/tags/v3.211.1', '', 'stable'],
    ['release', 'refs/tags/v3.211.1-beta.4', '', 'beta'],
    ['pull_request', 'refs/pull/12/merge', 'stable', 'stable'],
    ['pull_request', 'refs/pull/12/merge', 'main', 'beta'],
    ['workflow_dispatch', 'refs/heads/stable', '', 'stable'],
    ['workflow_dispatch', 'refs/heads/main', '', 'beta'],
    // Anything else gets no stamp: the version decides.
    ['workflow_dispatch', 'refs/heads/feat/x', '', ''],
    ['push', 'refs/tags/updater-v1.0.1', '', ''],
  ])('%s %s (base %s) -> %p', (event, ref, baseRef, expected) => {
    expect(channelFor(event, ref, baseRef)).toBe(expected);
  });
});

describe('image workflow', () => {
  const workflow = yaml.load(read('.github/workflows/_docker-image-build.yml'));
  const steps = workflow.jobs.build.steps;

  it('derives the channel from the event, ref and PR base before building', () => {
    const index = steps.findIndex((s) => s.id === 'channel');
    expect(index).toBeGreaterThan(-1);
    const step = steps[index];
    expect(step.run).toContain('.github/scripts/build-channel.sh');
    expect(step.env).toEqual({
      EVENT_NAME: '${{ github.event_name }}',
      REF: '${{ github.event_name == \'release\' && format(\'refs/tags/{0}\', github.event.release.tag_name) || github.ref }}',
      BASE_REF: '${{ github.base_ref }}',
    });
    const build = steps.findIndex((s) => s.id === 'build');
    expect(index).toBeLessThan(build);
  });

  it('passes it to the image build', () => {
    const build = steps.find((s) => s.id === 'build');
    expect(build.with['build-args']).toContain('BUILD_CHANNEL=${{ steps.channel.outputs.channel }}');
  });

  it('builds every backend-running image through that workflow', () => {
    const caller = yaml.load(read('.github/workflows/docker-build.yml'));
    const files = Object.values(caller.jobs)
      .filter((job) => job.uses === './.github/workflows/_docker-image-build.yml')
      .map((job) => job.with.file);
    expect(files).toEqual(expect.arrayContaining(['./backend/Dockerfile', './Dockerfile.aio']));
  });
});

describe.each(['backend/Dockerfile', 'Dockerfile.aio'])('%s', (file) => {
  const runtime = read(file).split(/^FROM /m).pop();

  it('stamps BUILD_CHANNEL into /app in the runtime stage, as a file, not an ENV', () => {
    expect(runtime).toMatch(/^ARG BUILD_CHANNEL$/m);
    expect(runtime).toContain('/app/BUILD_CHANNEL');
    expect(runtime).not.toMatch(/^ENV .*BUILD_CHANNEL/m);
  });

  it('writes the stamp after the source copy, so a stray file in the context cannot set it', () => {
    const lastCopy = Math.max(...[...runtime.matchAll(/^COPY .*$/gm)].filter((m) => !m[0].includes('frontend')).map((m) => m.index));
    expect(runtime.indexOf('/app/BUILD_CHANNEL')).toBeGreaterThan(lastCopy);
  });
});
