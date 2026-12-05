/**
 * The prebuilt download-all ZIP on two replicas, PostgreSQL (issue 2698).
 * Runs the core migrations in a schema of its own; gated on
 * PICPEAK_PG_TEST_URL (CI sets it).
 */
const { defineReplicaSuite } = require('./helpers/downloadZipReplicaScenarios');

const pgUrl = process.env.PICPEAK_PG_TEST_URL;

if (pgUrl) {
  defineReplicaSuite('prebuilt download-all ZIP across replicas on PostgreSQL (issue 2698)', async () => {
    const { db, teardown } = await require('./helpers/pgLockOrder').bootPgSchema(pgUrl, 'zip_replicas');
    return { db, teardown };
  });
} else {
  describe.skip('prebuilt download-all ZIP across replicas on PostgreSQL (issue 2698)', () => {
    test('needs PICPEAK_PG_TEST_URL', () => {});
  });
}
