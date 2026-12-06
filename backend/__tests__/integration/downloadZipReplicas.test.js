/**
 * The prebuilt download-all ZIP on two replicas, SQLite (issue 2698). The
 * scenarios are in helpers/downloadZipReplicaScenarios.js; the PostgreSQL
 * run is downloadZipReplicas.pg.test.js.
 */
const { defineReplicaSuite } = require('./helpers/downloadZipReplicaScenarios');

defineReplicaSuite('prebuilt download-all ZIP across replicas on SQLite (issue 2698)', async () => {
  const { db, cleanup } = await require('./helpers/crmDb').bootCrmDb();
  return { db, teardown: cleanup };
});
