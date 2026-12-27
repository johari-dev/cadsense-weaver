// Maps changed files to workspace packages for scripts/check-changed.ts and CI. Unknown
// paths affect every package; recognized packages pull in their dependents.
//
//   node .github/scripts/ci-changes.cjs [base]   print the CI jobs that HEAD's changes since
//                                                base need, as key=value lines; all without one
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

const root = path.resolve(__dirname, "../..");

const INERT = [/^[^/]+\.md$/, /^LICENSE$/];

// The root test config loads these, so they reach packages that do not depend on them.
const RUNS_EVERYTHING = /^(packages\/shared\/|scripts\/lib\/(cached-tests|cli-test-files)\.ts$)/;

// Includes cross-package reads absent from package.json dependencies.
const EXTRA_OWNERS = [
  // Vite configs and tsconfigs of these apps import scripts/lib directly.
  [/^scripts\/lib\//, ["@t3tools/desktop", "@t3tools/web", "t3"]],
  // The Build job launches the desktop app, and rebuilds a CAD part, with these.
  [
    /^scripts\/((smoke-desktop-app|verify-built-cad-rebuild)\.ts$|fixtures\/desktop-launch\/)/,
    ["@t3tools/desktop"],
  ],
  // The CAD Scenario job plays these in it.
  [
    /^scripts\/(e2e\.config\.ts$|scenarios\/((app|shell)\.ts$|(cad-panel|robot-flow)\/))/,
    ["@t3tools/desktop"],
  ],
];
// The robot runs in the built desktop, against the same local service as the panel scenario.
const ROBOT_FLOW = [
  /^apps\/web\/src\/(components\/chat\/RightPanelSurfaceContent\.tsx|rightPanelStore\.ts)$/,
  /^apps\/server\/src\/mcp\/McpHttpServer\.ts$/,
  /^apps\/(web|server|desktop)\/src\/(.*\/)?(cad|onshape)/i,
  /^packages\/(featurescript\/|(contracts|shared)\/src\/(desktop)?(cad|onshape))/i,
  /^scripts\/scenarios\/((app|shell)\.ts$|cad-panel\/|robot-flow\/)/,
  /^\.github\/(scripts\/ci-changes\.cjs|workflows\/ci\.yml)$/,
];
const RUST = /^native\/resource-monitor\//;

// These tests read other packages without declaring dependencies.
const TEST_ONLY_DEPS = {
  t3: ["@t3tools/client-runtime"],
  "@t3tools/scripts": ["@t3tools/desktop", "@t3tools/web", "t3", "@t3tools/provider-cursor"],
};
// The server bundles the web build without importing it.
const BUILD_ONLY_DEPS = { t3: ["@t3tools/web"] };

function readWorkspace() {
  const patterns = [];
  let inPackages = false;
  for (const line of fs.readFileSync(path.join(root, "pnpm-workspace.yaml"), "utf8").split("\n")) {
    if (/^[^\s#]/.test(line)) inPackages = line.startsWith("packages:");
    const entry = inPackages && line.match(/^\s+-\s+["']?([^"'\s]+)/);
    if (entry) patterns.push(entry[1]);
  }

  // Missing a package would skip its tests, so fail on any form this does not read.
  if (patterns.length === 0) throw new Error("No packages found in pnpm-workspace.yaml");
  const unread = patterns.find((pattern) => /[*?!{[(]/.test(pattern.replace(/\/\*$/, "")));
  if (unread) throw new Error(`Unsupported pattern in pnpm-workspace.yaml: ${unread}`);

  const dirs = patterns.flatMap((pattern) => {
    if (!pattern.endsWith("/*")) return [pattern];
    const parent = pattern.slice(0, -2);
    return fs.readdirSync(path.join(root, parent)).map((name) => `${parent}/${name}`);
  });

  const packages = [];
  for (const dir of dirs) {
    const manifestPath = path.join(root, dir, "package.json");
    if (!fs.existsSync(manifestPath)) continue;
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    const deps = {
      ...manifest.dependencies,
      ...manifest.devDependencies,
      ...manifest.peerDependencies,
    };
    packages.push({
      name: manifest.name,
      dir,
      hasTest: Boolean(manifest.scripts?.test),
      deps: Object.keys(deps).filter(
        (dep) =>
          String(deps[dep]).startsWith("workspace:") &&
          !BUILD_ONLY_DEPS[manifest.name]?.includes(dep),
      ),
    });
  }
  return packages;
}

// [] means inert; null means unknown and affects every package.
function ownersOf(file, roots) {
  const extra = EXTRA_OWNERS.flatMap(([pattern, names]) => (pattern.test(file) ? names : []));
  if (INERT.some((pattern) => pattern.test(file))) return extra;
  // A manifest can change dependencies or versions other packages read.
  if (path.posix.basename(file) === "package.json") return null;
  if (RUNS_EVERYTHING.test(file)) return null;
  // scripts/build-desktop-artifact.test.ts reads the crates' sources.
  if (RUST.test(file)) return ["@t3tools/scripts", ...extra];

  let end = file.lastIndexOf("/");
  while (end > 0) {
    const owner = roots.get(file.slice(0, end));
    if (owner) return [owner.name, ...extra];
    end = file.lastIndexOf("/", end - 1);
  }
  return extra.length > 0 ? extra : null;
}

// Slow suites that a change to every package leaves to the run on main. Only a change
// inside the package, or in one it depends on, runs them on a pull request.
const ONLY_WHEN_TOUCHED = ["@t3tools/featurescript"];

// The CI jobs of these packages; every other package's tests share one job.
const OWN_JOB = ["t3", "@t3tools/web"];

// `files` is null for a full run.
function decide(files, packages) {
  const all = new Set(packages.map((pkg) => pkg.name));
  const roots = new Map(packages.map((pkg) => [pkg.dir, pkg]));
  // The packages these files are in, then their dependents.
  const related = new Set();
  let everything = files === null;
  let rust = false;

  for (const file of files ?? []) {
    if (RUST.test(file)) rust = true;
    for (const pkg of packages) if (file.startsWith(`${pkg.dir}/`)) related.add(pkg.name);
    const owners = ownersOf(file, roots);
    if (owners === null) {
      everything = true;
      console.error(`Affects every package: ${file}`);
    } else {
      for (const owner of owners) related.add(owner);
    }
  }

  let grew = true;
  while (grew) {
    grew = false;
    for (const pkg of packages) {
      if (!related.has(pkg.name) && pkg.deps.some((dep) => related.has(dep))) {
        related.add(pkg.name);
        grew = true;
      }
    }
  }
  for (const [name, deps] of Object.entries(TEST_ONLY_DEPS)) {
    if (deps.some((dep) => related.has(dep))) related.add(name);
  }

  const affected = everything ? all : related;
  const leftToMain = (name) =>
    files !== null && ONLY_WHEN_TOUCHED.includes(name) && !related.has(name);
  const has = (name) => affected.has(name);
  const testFilters = packages
    .filter((pkg) => pkg.hasTest && has(pkg.name) && !OWN_JOB.includes(pkg.name))
    .filter((pkg) => !leftToMain(pkg.name))
    .map((pkg) => `--filter=${pkg.name}`);
  return {
    affected: [...affected].sort(),
    outputs: {
      build: has("@t3tools/desktop") || has("t3") || has("@t3tools/web"),
      robot_flow:
        files === null || files.some((file) => ROBOT_FLOW.some((pattern) => pattern.test(file))),
      test_server: has("t3"),
      test_web: has("@t3tools/web"),
      test: testFilters.length > 0,
      test_filters: testFilters.join(" "),
      rust: everything || rust,
    },
  };
}

module.exports = { readWorkspace, decide };

if (require.main === module) {
  const base = process.argv[2];
  // --no-renames lists a rename as its old and new path.
  const files = base
    ? execFileSync("git", ["diff", "--name-only", "--no-renames", "-z", base, "HEAD"], {
        cwd: root,
        encoding: "utf8",
        maxBuffer: 64 * 1024 * 1024,
      })
        .split("\0")
        .filter(Boolean)
    : null;
  for (const [job, value] of Object.entries(decide(files, readWorkspace()).outputs)) {
    console.log(`${job}=${value}`);
  }
}
