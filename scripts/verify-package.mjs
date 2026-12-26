import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

const readJson = (file) => JSON.parse(readFileSync(file, "utf8"));
const pkg = readJson("package.json");
const lock = readJson("package-lock.json");
const server = readJson("server.json");
assert.equal(server.name, pkg.mcpName, "MCP server name differs from package metadata");
assert.equal(server.version, pkg.version, "MCP server version differs from package version");
const registration = server.packages.find((entry) => entry.registryType === "npm" && entry.identifier === pkg.name);
assert.equal(registration?.version, pkg.version, "MCP npm registration must reference the release version");
for (const entry of [lock, lock.packages[""]]) {
  assert.equal(entry.name, pkg.name);
  assert.equal(entry.version, pkg.version, "Lockfile version differs from package version");
}

const publicPaths = execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard", "-z"], { encoding: "utf8" }).split("\0").filter(Boolean);
const privatePaths = publicPaths.filter((path) => /(?:^|\/)(?:private|node_modules|dist|test-results|playwright-report|\.claude-flow|\.cloudeflow|\.DS_Store)(?:\/|$)|\.(?:hide|local)\.md$/.test(path)
  || path.split("/").some((part) => part.startsWith(".env") && part !== ".env.example"));
assert.deepEqual(privatePaths, [], "Git publication must not contain local environment, private notes or generated artifacts");

const [artifact] = JSON.parse(execFileSync("npm", ["pack", "--dry-run", "--ignore-scripts", "--json"], { encoding: "utf8" }));
const packed = new Set(artifact.files.map(({ path }) => path));
for (const file of [pkg.main, ...Object.values(pkg.bin), "server.json"]) {
  assert.ok(packed.has(file), `Missing npm entry point or manifest: ${file}`);
}
const privateFiles = artifact.files.filter(({ path }) => /(?:^|\/)(?:private|fixtures|data|\.env)(?:\/|$)|\.(?:hide|local)\.md$/.test(path));
assert.equal(artifact.files.some(({ path }) => path.startsWith("frontend/")), false, "The backend npm package stays independent of frontend tooling");
assert.deepEqual(privateFiles, [], "npm must not contain private notes, fixtures, source data or credentials");
console.log(`${artifact.id}: ${artifact.entryCount} files, no private artifacts`);
