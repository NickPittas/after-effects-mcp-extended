import { execFileSync as nodeExecFileSync } from "node:child_process";
import { homedir as nodeHomedir } from "node:os";
import path from "node:path";

type BridgePathEnvironment = Record<string, string | undefined>;

export interface AeBridgePathDependencies {
  env?: BridgePathEnvironment;
  platform?: NodeJS.Platform | string;
  homedir?: () => string;
  queryDocuments?: () => string;
  execFileSync?: typeof nodeExecFileSync;
}

const WINDOWS_DOCUMENTS_POWERSHELL_ARGS = [
  "-NoProfile",
  "-NonInteractive",
  "-Command",
  "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); [Environment]::GetFolderPath('MyDocuments')",
];

function isWindowsFullyQualifiedPath(value: string): boolean {
  if (!path.win32.isAbsolute(value)) return false;
  // path.win32.isAbsolute also accepts a current-drive rooted path such as
  // "\\Documents". Require a drive root or UNC server/share so the result
  // is stable across processes with different current drives.
  if (/^[A-Za-z]:[\\/]/.test(value)) return true;
  const unc = value.match(/^(?:\\\\|\/\/)([^\\/]+)[\\/]([^\\/]+)(?:[\\/]|$)/);
  return !!unc && unc[1] !== "." && unc[1] !== "?" && unc[2].length > 0;
}

function validatePathString(value: unknown, platform: string, label: string): string {
  if (typeof value !== "string" || value.length === 0 || value.trim().length === 0) {
    throw new Error(label + " must be a nonempty absolute path.");
  }
  if (value.indexOf("\0") !== -1 || /[\r\n]/.test(value)) {
    throw new Error(label + " must not contain NUL or newline characters.");
  }
  if (platform === "win32") {
    if (!isWindowsFullyQualifiedPath(value)) throw new Error(label + " must be a fully qualified Windows path (drive-rooted or UNC).");
  } else if (!path.posix.isAbsolute(value)) {
    throw new Error(label + " must be an absolute POSIX path.");
  }
  return value;
}

function windowsPowerShellPath(env: BridgePathEnvironment): string {
  const systemRoot = env.SystemRoot || env.SYSTEMROOT;
  if (typeof systemRoot === "string" && isWindowsFullyQualifiedPath(systemRoot)) {
    return path.win32.join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  }
  return "powershell.exe";
}

function queryWindowsMyDocuments(env: BridgePathEnvironment, execFile: typeof nodeExecFileSync): string {
  const executable = windowsPowerShellPath(env);
  const output = execFile(executable, WINDOWS_DOCUMENTS_POWERSHELL_ARGS, {
    encoding: "utf8",
    windowsHide: true,
    timeout: 5000,
  });
  return String(output).replace(/^\uFEFF/, "").trim();
}

/** Resolve the bridge directory without creating it or touching the filesystem. */
export function resolveAeBridgeDirectory(dependencies: AeBridgePathDependencies = {}): string {
  const env = dependencies.env || process.env;
  const platform = dependencies.platform || process.platform;
  const pathApi = platform === "win32" ? path.win32 : path.posix;

  if (env.AE_MCP_BRIDGE_DIR !== undefined) {
    return validatePathString(env.AE_MCP_BRIDGE_DIR, platform, "AE_MCP_BRIDGE_DIR");
  }

  if (platform === "win32") {
    let documents: string;
    try {
      documents = dependencies.queryDocuments
        ? dependencies.queryDocuments()
        : queryWindowsMyDocuments(env, dependencies.execFileSync || nodeExecFileSync);
    } catch (error) {
      throw new Error("Could not resolve Windows Known Folder MyDocuments: " + String(error));
    }
    if (typeof documents === "string") documents = documents.replace(/^\uFEFF/, "").trim();
    const absoluteDocuments = validatePathString(documents, platform, "Windows Known Folder MyDocuments");
    return pathApi.join(absoluteDocuments, "ae-mcp-bridge");
  }

  const home = (dependencies.homedir || nodeHomedir)();
  const absoluteHome = validatePathString(home, platform, "Home directory");
  return pathApi.join(absoluteHome, "Documents", "ae-mcp-bridge");
}

/** Create a resolver-backed getter with one successful resolution per process. */
export function createCachedAeBridgeDirectoryGetter(dependencies?: AeBridgePathDependencies): () => string {
  let cachedDirectory: string | undefined;
  return function getCachedAeBridgeDirectory(): string {
    if (cachedDirectory === undefined) cachedDirectory = resolveAeBridgeDirectory(dependencies);
    return cachedDirectory;
  };
}

/** Default cached bridge path used by Node consumers. */
export const getAeBridgeDirectory = createCachedAeBridgeDirectoryGetter();
