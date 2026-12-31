// Stages updater-helper with a complete production dependency tree for extraResources.
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const repoRoot = path.join(__dirname, "..");
const sourceHelper = path.join(repoRoot, "electron", "updater-helper");
const sourceCore = path.join(repoRoot, "electron", "updater-core.cjs");
const stagedRoot = path.join(repoRoot, "build", "updater-helper");

function packageNameFromSpecifier(specifier) {
  if (specifier.startsWith("@")) {
    const [scope, name] = specifier.split("/");
    if (!name) throw new Error(`Invalid scoped package specifier: ${specifier}`);
    return `${scope}/${name}`;
  }
  return specifier.split("/")[0];
}

function packageRootFromFile(file, packageName) {
  const needle = `${path.sep}node_modules${path.sep}${packageName.split("/").join(path.sep)}`;
  const index = file.lastIndexOf(needle);
  if (index === -1) {
    throw new Error(`Cannot locate package root for ${packageName} from ${file}`);
  }
  return file.slice(0, index + needle.length);
}

function resolvePackageRoot(packageName, fromDir) {
  const packageJson = require.resolve(`${packageName}/package.json`, { paths: [fromDir] });
  return packageRootFromFile(packageJson, packageName);
}

function copyPackageTree(packageName, fromDir, destinationNodeModules, copied) {
  const sourceRoot = resolvePackageRoot(packageName, fromDir);
  const destinationRoot = path.join(destinationNodeModules, ...packageName.split("/"));
  const copyKey = `${sourceRoot}|${destinationRoot}`;
  if (copied.has(copyKey)) return destinationRoot;
  copied.add(copyKey);

  fs.mkdirSync(path.dirname(destinationRoot), { recursive: true });
  fs.cpSync(sourceRoot, destinationRoot, {
    recursive: true,
    filter: (source) => path.basename(source) !== "node_modules",
  });

  const manifest = JSON.parse(fs.readFileSync(path.join(sourceRoot, "package.json"), "utf8"));
  const dependencies = Object.keys(manifest.dependencies || {});
  for (const dependency of dependencies) {
    copyPackageTree(dependency, sourceRoot, destinationNodeModules, copied);
  }
  return destinationRoot;
}

function collectDirectDependencies(file) {
  const source = fs.readFileSync(file, "utf8");
  const matches = source.matchAll(/\brequire\(\s*["']([^"']+)["']\s*\)/g);
  const packages = new Set();
  for (const match of matches) {
    const specifier = match[1];
    if (specifier.startsWith(".") || specifier.startsWith("node:")) continue;
    const builtin = require("node:module").isBuiltin(specifier);
    if (builtin) continue;
    packages.add(packageNameFromSpecifier(specifier));
  }
  return [...packages];
}

function stageUpdaterHelper() {
  fs.rmSync(stagedRoot, { recursive: true, force: true });
  fs.mkdirSync(stagedRoot, { recursive: true });
  fs.cpSync(sourceHelper, stagedRoot, { recursive: true });
  fs.copyFileSync(sourceCore, path.join(stagedRoot, "updater-core.cjs"));

  const destinationNodeModules = path.join(stagedRoot, "node_modules");
  const copied = new Set();
  const roots = [
    ...collectDirectDependencies(sourceCore),
    ...collectDirectDependencies(path.join(sourceHelper, "main.cjs")),
  ];
  for (const packageName of new Set(roots)) {
    copyPackageTree(packageName, repoRoot, destinationNodeModules, copied);
  }
  return stagedRoot;
}

function assertHelperLoads(staged = stagedRoot) {
  const result = spawnSync(process.execPath, [path.join(staged, "main.cjs")], {
    cwd: staged,
    encoding: "utf8",
    env: {
      ...process.env,
      NODE_PATH: "",
      ELECTRON_RUN_AS_NODE: "1",
    },
  });
  const output = `${result.stdout || ""}\n${result.stderr || ""}`;
  if (/cannot find module/i.test(output) || result.error) {
    throw new Error(`Packaged updater helper is missing a dependency:\n${output}\n${result.error || ""}`);
  }
}

function listStagedPackages(staged = stagedRoot) {
  const nodeModules = path.join(staged, "node_modules");
  if (!fs.existsSync(nodeModules)) return [];
  const packages = [];
  for (const entry of fs.readdirSync(nodeModules, { withFileTypes: true })) {
    if (entry.name.startsWith("@")) {
      const scopeDir = path.join(nodeModules, entry.name);
      for (const nested of fs.readdirSync(scopeDir, { withFileTypes: true })) {
        if (nested.isDirectory()) packages.push(`${entry.name}/${nested.name}`);
      }
    } else if (entry.isDirectory()) {
      packages.push(entry.name);
    }
  }
  return packages.sort();
}

if (require.main === module) {
  const staged = stageUpdaterHelper();
  assertHelperLoads(staged);
  const packages = listStagedPackages(staged);
  if (!packages.includes("concat-map")) {
    throw new Error("Staged helper is missing concat-map after dependency closure.");
  }
  console.log(`Staged updater helper at ${staged}`);
  console.log(`Packaged helper modules: ${packages.join(", ")}`);
}

module.exports = {
  stagedRoot,
  stageUpdaterHelper,
  assertHelperLoads,
  listStagedPackages,
};
