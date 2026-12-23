import assert from "node:assert/strict";
import fs from "node:fs";
import ts from "typescript";

const source = fs.readFileSync("src/ae-bridge-path.ts", "utf8");
const normalizedHelperRuntime = source
  .replace(/\r\n/g, "\n")
  .replace(/^import .*;\n/gm, "")
  .replace(/^export /gm, "")
  .trim();
const compiled = ts.transpileModule(source, {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022 },
}).outputText;
const moduleUrl = "data:text/javascript;base64," + Buffer.from(compiled).toString("base64");
const { createCachedAeBridgeDirectoryGetter, resolveAeBridgeDirectory } = await import(moduleUrl);

const piSource = fs.readFileSync("assets/pi-after-effects-extension.ts", "utf8").replace(/\r\n/g, "\n");
const embeddedPathRuntime = piSource
  .split("// BEGIN embedded bridge path runtime (kept identical by parity tests)\n")[1]
  ?.split("// END embedded bridge path runtime")[0]
  ?.trim();
assert.equal(embeddedPathRuntime, normalizedHelperRuntime, "Installed standalone Pi embeds exactly the reviewed bridge path runtime.");

assert.equal(resolveAeBridgeDirectory({
  platform: "win32",
  env: { SystemRoot: "C:\\Windows" },
  queryDocuments: () => "C:\\Users\\Νικολάου\\OneDrive\\Έγγραφα\r\n",
}), "C:\\Users\\Νικολάου\\OneDrive\\Έγγραφα\\ae-mcp-bridge", "Known Folder redirection and Unicode paths are respected");
assert.equal(resolveAeBridgeDirectory({
  platform: "win32",
  env: {},
  queryDocuments: () => "\\\\fileserver\\users$\\Nick\\Documents",
}), "\\\\fileserver\\users$\\Nick\\Documents\\ae-mcp-bridge", "UNC Known Folder paths are preserved");

let overrideQueries = 0;
assert.equal(resolveAeBridgeDirectory({
  platform: "win32",
  env: { AE_MCP_BRIDGE_DIR: "D:\\shared\\after-effects\\bridge" },
  queryDocuments: () => { overrideQueries++; return "C:\\ignored"; },
  execFileSync: () => { throw new Error("must not execute for an override"); },
}), "D:\\shared\\after-effects\\bridge");
assert.equal(overrideQueries, 0, "an absolute override bypasses Known Folder lookup");

for (const invalid of ["", "   ", "relative\\bridge", "C:drive-relative", "\\root-relative", "C:\\bad\npath", "C:\\bad\0path"]) {
  assert.throws(() => resolveAeBridgeDirectory({ platform: "win32", env: { AE_MCP_BRIDGE_DIR: invalid }, queryDocuments: () => "C:\\ignored" }), /AE_MCP_BRIDGE_DIR/,
    `invalid Windows override rejected: ${JSON.stringify(invalid)}`);
}
assert.throws(() => resolveAeBridgeDirectory({ platform: "linux", env: { AE_MCP_BRIDGE_DIR: "relative/bridge" }, homedir: () => "/home/nick" }), /AE_MCP_BRIDGE_DIR/);

let fallbackHomeCalls = 0;
assert.throws(() => resolveAeBridgeDirectory({
  platform: "win32",
  env: { SystemRoot: "C:\\Windows", HOME: "C:\\Users\\Nick", USERPROFILE: "C:\\Users\\Nick" },
  homedir: () => { fallbackHomeCalls++; return "C:\\Users\\Nick"; },
  queryDocuments: () => { throw new Error("PowerShell unavailable"); },
}), /Could not resolve Windows Known Folder MyDocuments.*PowerShell unavailable/);
assert.equal(fallbackHomeCalls, 0, "Windows query failure never falls back to HOME/Documents");
assert.throws(() => resolveAeBridgeDirectory({ platform: "win32", env: {}, queryDocuments: () => "" }), /Windows Known Folder MyDocuments must be a nonempty absolute path/);
assert.throws(() => resolveAeBridgeDirectory({ platform: "win32", env: {}, queryDocuments: () => "Documents" }), /fully qualified Windows path/);
assert.equal(resolveAeBridgeDirectory({ platform: "linux", env: {}, homedir: () => "/home/nick" }), "/home/nick/Documents/ae-mcp-bridge");

let queriedExecutable = "";
let queriedArgs = null;
let queriedOptions = null;
assert.equal(resolveAeBridgeDirectory({
  platform: "win32",
  env: { SystemRoot: "C:\\Windows" },
  execFileSync: (executable, args, options) => {
    queriedExecutable = executable;
    queriedArgs = args;
    queriedOptions = options;
    return "C:\\Users\\Νικολάου\\Documents\r\n";
  },
}), "C:\\Users\\Νικολάου\\Documents\\ae-mcp-bridge");
assert.equal(queriedExecutable, "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe");
assert.deepEqual(queriedArgs, ["-NoProfile", "-NonInteractive", "-Command", "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); [Environment]::GetFolderPath('MyDocuments')"]);
assert.deepEqual(queriedOptions, { encoding: "utf8", windowsHide: true, timeout: 5000 });
assert.equal(queriedArgs.some(argument => argument.includes("Nick")), false, "user paths are not interpolated into a shell command");

let cacheQueries = 0;
const cachedGetter = createCachedAeBridgeDirectoryGetter({
  platform: "win32",
  env: { SystemRoot: "C:\\Windows" },
  queryDocuments: () => { cacheQueries++; return "C:\\Users\\Nick\\Documents"; },
});
assert.equal(cachedGetter(), "C:\\Users\\Nick\\Documents\\ae-mcp-bridge");
assert.equal(cachedGetter(), "C:\\Users\\Nick\\Documents\\ae-mcp-bridge");
assert.equal(cacheQueries, 1, "successful path resolution is cached");

const [indexSource, chatHostSource, piInstallerSource, cepInstallerSource, standaloneInstallerSource, cepSource] = [
  "src/index.ts",
  "src/chat-host.ts",
  "install-bridge.js",
  "install-cep.ps1",
  "install-standalone.ps1",
  "cep/main.js",
].map((file) => fs.readFileSync(file, "utf8"));
const packageScripts = JSON.parse(fs.readFileSync("package.json", "utf8")).scripts;
assert.match(indexSource, /import \{ getAeBridgeDirectory \} from "\.\/ae-bridge-path\.js"/);
assert.match(indexSource, /const bridgeDir = getAeBridgeDirectory\(\)/);
assert.match(indexSource, /fs\.mkdirSync\(bridgeDir, \{ recursive: true \}\)/, "MCP creates the resolved bridge directory");
assert.match(chatHostSource, /const AE_BRIDGE_DIR = getAeBridgeDirectory\(\)/);
assert.match(chatHostSource, /const CHAT_DIR = path\.join\(AE_BRIDGE_DIR, "codex-chat"\)/);
assert.match(chatHostSource, /path\.join\(AE_BRIDGE_DIR, "bin", "after-effects-mcp-extended\.exe"\)/);
assert.match(chatHostSource, /path\.join\(AE_BRIDGE_DIR, "bin", "pi-after-effects-extension\.ts"\)/);
assert.match(piSource, /const bridgeDirectory = getAeBridgeDirectory\(\)/);
assert.match(piSource, /If AfterEffectsMCP returns an approval rejection, unavailable bridge, or transport failure/);
assert.match(piInstallerSource, /import \{ getAeBridgeDirectory \} from '\.\/build\/ae-bridge-path\.js'/);
assert.match(piInstallerSource, /path\.join\(getAeBridgeDirectory\(\), 'bin'\)/);
assert.match(packageScripts["build:bridge-path"], /esbuild .*src\/ae-bridge-path\.ts .*build\/ae-bridge-path\.js/);
assert.match(packageScripts.build, /npm run build:bridge-path/, "the documented build produces the resolver imported by install-bridge.js");
for (const [file, psSource] of [["CEP", cepInstallerSource], ["standalone", standaloneInstallerSource]]) {
  assert.match(psSource, /\[Environment\]::GetFolderPath\('MyDocuments'\)/, `${file} installer asks Windows for the actual Known Folder`);
  assert.match(psSource, /\$env:AE_MCP_BRIDGE_DIR/, `${file} installer honors the bridge directory override`);
  assert.match(psSource, /IndexOf\(\[char\]0\).*\[\\r\\n\]/, `${file} installer rejects NUL and multiline paths`);
  assert.match(psSource, /driveRootedBridgePath.*fullyQualifiedUncBridgePath/s, `${file} installer accepts only drive-rooted or UNC paths`);
  assert.match(psSource, /Join-Path \(Join-Path \$bridgeDirectory "codex-chat"\) "host\.lock"/);
}

const normalizeStart = cepSource.indexOf("  function normalizeSystemPath(value) {");
const normalizeEnd = cepSource.indexOf("\n  var documentsPath", normalizeStart);
const ensureStart = cepSource.indexOf("  function ensureFolder(folderPath) {");
const ensureEnd = cepSource.indexOf("\n  function queueRequest", ensureStart);
assert.ok(normalizeStart >= 0 && normalizeEnd > normalizeStart && ensureStart >= 0 && ensureEnd > ensureStart, "CEP path helpers are present");
const cepHelpers = new Function("cep", `${cepSource.slice(normalizeStart, normalizeEnd)}\n${cepSource.slice(ensureStart, ensureEnd)}\nreturn { normalizeSystemPath, ensureFolder };`);
const madeFolders = [];
const { normalizeSystemPath, ensureFolder } = cepHelpers({ fs: { makedir: (folder) => madeFolders.push(folder) } });
assert.equal(normalizeSystemPath("file:///C:/Users/Nick/Documents"), "C:/Users/Nick/Documents");
assert.equal(normalizeSystemPath("file://C:/Users/Nick/Documents"), "C:/Users/Nick/Documents");
assert.equal(normalizeSystemPath("file://fileserver/users$/Νικολάου/Documents"), "//fileserver/users$/Νικολάου/Documents");
assert.equal(normalizeSystemPath("\\\\fileserver\\users$\\Nick\\Documents"), "//fileserver/users$/Nick/Documents");
assert.equal(normalizeSystemPath("C:\\Users\\Nick\\100% render"), "C:/Users/Nick/100% render");
assert.equal(normalizeSystemPath("file:///C:/Users/Nick/100%25%20render"), "C:/Users/Nick/100% render");
ensureFolder("C:/Users/Nick/Documents/ae-mcp-bridge/codex-chat/requests");
assert.deepEqual(madeFolders, ["C:/Users", "C:/Users/Nick", "C:/Users/Nick/Documents", "C:/Users/Nick/Documents/ae-mcp-bridge", "C:/Users/Nick/Documents/ae-mcp-bridge/codex-chat", "C:/Users/Nick/Documents/ae-mcp-bridge/codex-chat/requests"]);
madeFolders.length = 0;
ensureFolder("//fileserver/users$/Nick/Documents/ae-mcp-bridge/codex-chat/requests");
assert.deepEqual(madeFolders, ["//fileserver/users$/Nick", "//fileserver/users$/Nick/Documents", "//fileserver/users$/Nick/Documents/ae-mcp-bridge", "//fileserver/users$/Nick/Documents/ae-mcp-bridge/codex-chat", "//fileserver/users$/Nick/Documents/ae-mcp-bridge/codex-chat/requests"]);
assert.throws(() => ensureFolder("//fileserver"), /UNC paths must include a server and share/);

console.log("Canonical bridge path resolution tests passed.");
