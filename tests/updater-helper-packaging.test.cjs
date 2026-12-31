const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const {
  stagedRoot,
  stageUpdaterHelper,
  assertHelperLoads,
  listStagedPackages,
} = require("../scripts/stage-updater-helper.cjs");

test("updater helper packaging includes the full production dependency closure", () => {
  const staged = stageUpdaterHelper();
  assert.equal(staged, stagedRoot);
  assert.ok(fs.existsSync(path.join(staged, "main.cjs")));
  assert.ok(fs.existsSync(path.join(staged, "updater-core.cjs")));

  const packages = listStagedPackages(staged);
  for (const required of ["@electron/asar", "proper-lockfile", "glob", "minimatch", "concat-map", "balanced-match"]) {
    assert.ok(packages.includes(required), `missing packaged dependency ${required}: ${packages.join(", ")}`);
  }

  assertHelperLoads(staged);

  const isolatedCore = spawnSync(
    process.execPath,
    ["-e", "require('./updater-core.cjs'); console.log('helper-core-ok');"],
    {
      cwd: staged,
      encoding: "utf8",
      env: { ...process.env, NODE_PATH: "" },
    }
  );
  assert.equal(isolatedCore.status, 0, isolatedCore.stderr);
  assert.match(isolatedCore.stdout, /helper-core-ok/);
});
