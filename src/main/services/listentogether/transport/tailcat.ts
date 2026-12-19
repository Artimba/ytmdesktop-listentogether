import "./ws-env";
import {
  execFile,
  spawn as nodeSpawn,
  type ChildProcess,
  type SpawnOptions,
} from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import WebSocket from "ws";
import {
  noopLogger,
  redactInviteUrl,
  type ListenTogetherLogger,
} from "~shared/listentogether/logger";
import { isAllowedSignalingUrl } from "~shared/listentogether/protocol";
import type { DirectWebSocketFactory } from "./direct-ws";
import {
  getDefaultWasmProbePool,
  resolveTailcatWasmAssets,
  resolveTailcatWasmWorkerPath,
  resolveWasmDerpMapUrl,
  resolveWasmFullDerpMapUrl,
  TailcatWasmWorkerClient,
  type TailcatWasmAssets,
} from "./tailcat-wasm";
import type { ITransport, TransportConnection } from "./types";
import { createTransportConnection } from "./ws-connection";

const TAILCAT_ADDR_RE = /\btc[A-Za-z0-9_-]{16,}\b/;
const TAILCAT_ADDR_STRICT_RE = /^tc[A-Za-z0-9_-]{14,510}$/;
const DEFAULT_SIDECAR_START_TIMEOUT_MS = 15_000;
const DEFAULT_TAILCAT_REMOTE_PORT = 47_820;
const DEFAULT_FORWARD_TIMEOUT_MS = 10_000;
const DEFAULT_STOP_KILL_GRACE_MS = 2_000;
const FORWARD_CONNECT_RETRY_MS = 25;
const MAX_OUTPUT_BUFFER_CHARS = 32_768;

export type TailcatChildProcess = Pick<
  ChildProcess,
  "stdout" | "stderr" | "kill" | "on" | "once" | "removeListener"
> & {
  exitCode?: number | null;
  signalCode?: NodeJS.Signals | null;
};

export type TailcatSpawnFn = (
  command: string,
  args: string[],
  options: SpawnOptions,
) => TailcatChildProcess;

export type ResolveTailcatBinaryOptions = {
  envBin?: string;
  resourcesPath?: string;
  appPath?: string;
  platform?: NodeJS.Platform;
  existsSync?: (p: string) => boolean;
  whichSync?: (bin: string) => string | null;
};

function defaultWhichSync(
  bin: string,
  existsSync: (p: string) => boolean,
): string | null {
  const pathEnv = process.env.PATH ?? "";
  for (const dir of pathEnv.split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, bin);
    try {
      if (existsSync(candidate) && fs.statSync(candidate).isFile()) {
        return candidate;
      }
    } catch {
      // ignore inaccessible PATH entries
    }
  }
  return null;
}

/**
 * Resolves the `tailcat` sidecar binary in priority order:
 * 1. `envBin ?? process.env.YTMD_TAILCAT_BIN`
 * 2. `<resourcesPath>/tailcat(.exe)`
 * 3. `<appPath>/resources/bin/tailcat(.exe)`
 * 4. System `PATH` (`tailcat(.exe)`)
 */
export function resolveTailcatBinary(
  options: ResolveTailcatBinaryOptions = {},
): string | null {
  const platform = options.platform ?? process.platform;
  const binName = platform === "win32" ? "tailcat.exe" : "tailcat";
  const existsSync = options.existsSync ?? fs.existsSync;
  const whichSync =
    options.whichSync ?? ((bin: string) => defaultWhichSync(bin, existsSync));

  const envBin =
    "envBin" in options ? options.envBin : process.env.YTMD_TAILCAT_BIN;
  const resourcesPath =
    "resourcesPath" in options
      ? options.resourcesPath
      : (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
  const appPath = "appPath" in options ? options.appPath : process.cwd();

  const candidates: Array<string | null | undefined> = [
    envBin || null,
    resourcesPath ? path.join(resourcesPath, binName) : null,
    appPath ? path.join(appPath, "resources", "bin", binName) : null,
  ];

  for (const candidate of candidates) {
    if (candidate && existsSync(candidate)) {
      return candidate;
    }
  }

  const pathMatch = whichSync(binName);
  if (pathMatch && existsSync(pathMatch)) {
    return pathMatch;
  }

  return null;
}

function resolveWasmRuntimeForCall(options: {
  binaryPath?: string;
  hasCustomSpawn?: boolean;
}): { assets: TailcatWasmAssets; workerPath: string } | null {
  if (
    options.binaryPath ||
    options.hasCustomSpawn ||
    process.env.YTMD_TAILCAT_BIN
  ) {
    return null;
  }
  const assets = resolveTailcatWasmAssets();
  if (!assets) return null;
  const workerPath = resolveTailcatWasmWorkerPath();
  if (!workerPath) return null;
  return { assets, workerPath };
}

export function isTailcatRuntimeAvailable(): boolean {
  if (resolveWasmRuntimeForCall({})) {
    return true;
  }
  return Boolean(resolveTailcatBinary());
}

function parseProbeStatusJson(raw: string): ProbeTailcatRoomStatusResult {
  try {
    const parsed = JSON.parse(raw) as {
      ok?: boolean;
      roomId?: unknown;
      roomName?: unknown;
      displayName?: unknown;
      memberCount?: unknown;
      trackTitle?: unknown;
      positionSec?: unknown;
      durationSec?: unknown;
    };
    return {
      online: Boolean(parsed?.ok),
      roomId:
        typeof parsed?.roomId === "string" && parsed.roomId.trim()
          ? parsed.roomId.trim()
          : null,
      roomName:
        typeof parsed?.roomName === "string" && parsed.roomName.trim()
          ? parsed.roomName.trim()
          : null,
      displayName:
        typeof parsed?.displayName === "string" && parsed.displayName.trim()
          ? parsed.displayName.trim().slice(0, 32)
          : null,
      memberCount:
        typeof parsed?.memberCount === "number"
          ? parsed.memberCount
          : undefined,
      trackTitle:
        typeof parsed?.trackTitle === "string" && parsed.trackTitle.trim()
          ? parsed.trackTitle.trim()
          : null,
      positionSec:
        typeof parsed?.positionSec === "number"
          ? parsed.positionSec
          : undefined,
      durationSec:
        typeof parsed?.durationSec === "number"
          ? parsed.durationSec
          : undefined,
    };
  } catch {
    return { online: false };
  }
}

export function extractPersistedKeyRegionId(
  privateKeyJson: string | undefined,
): number | null {
  if (!privateKeyJson) return null;
  try {
    const parsed = JSON.parse(privateKeyJson) as {
      Public?: { RegionID?: unknown };
    };
    const regionId = parsed?.Public?.RegionID;
    return typeof regionId === "number" && Number.isInteger(regionId)
      ? regionId
      : null;
  } catch {
    return null;
  }
}

export function clearPersistedKeyRegionId(
  privateKeyJson: string,
): string | null {
  try {
    const parsed = JSON.parse(privateKeyJson) as {
      Public?: Record<string, unknown>;
    };
    if (!parsed || typeof parsed !== "object" || !parsed.Public || typeof parsed.Public !== "object") {
      return null;
    }
    parsed.Public.RegionID = -1;
    return JSON.stringify(parsed);
  } catch {
    return null;
  }
}

function readCborArg(
  bytes: Uint8Array,
  state: { offset: number },
  ai: number,
): number | null {
  if (ai < 24) return ai;
  if (ai === 24) {
    if (state.offset + 1 > bytes.length) return null;
    return bytes[state.offset++];
  }
  if (ai === 25) {
    if (state.offset + 2 > bytes.length) return null;
    const val = (bytes[state.offset] << 8) | bytes[state.offset + 1];
    state.offset += 2;
    return val;
  }
  if (ai === 26) {
    if (state.offset + 4 > bytes.length) return null;
    const val =
      ((bytes[state.offset] << 24) >>> 0) +
      (bytes[state.offset + 1] << 16) +
      (bytes[state.offset + 2] << 8) +
      bytes[state.offset + 3];
    state.offset += 4;
    return val;
  }
  if (ai === 27) {
    if (state.offset + 8 > bytes.length) return null;
    let val = 0;
    for (let i = 0; i < 8; i++) {
      val = val * 256 + bytes[state.offset++];
      if (!Number.isSafeInteger(val)) return null;
    }
    return val;
  }
  return null;
}

function readCborTextString(
  bytes: Uint8Array,
  state: { offset: number },
): string | null {
  if (state.offset >= bytes.length) return null;
  const initial = bytes[state.offset++];
  if (initial >> 5 !== 3) return null;
  const len = readCborArg(bytes, state, initial & 0x1f);
  if (len === null || state.offset + len > bytes.length) return null;
  const text = Buffer.from(bytes.subarray(state.offset, state.offset + len)).toString("utf8");
  state.offset += len;
  return text;
}

function skipCborItem(
  bytes: Uint8Array,
  state: { offset: number },
  depth = 0,
): boolean {
  if (depth > 8 || state.offset >= bytes.length) return false;
  const initial = bytes[state.offset++];
  const major = initial >> 5;
  const ai = initial & 0x1f;

  if (major === 0 || major === 1) {
    return readCborArg(bytes, state, ai) !== null;
  }
  if (major === 2 || major === 3) {
    const len = readCborArg(bytes, state, ai);
    if (len === null || state.offset + len > bytes.length) return false;
    state.offset += len;
    return true;
  }
  if (major === 4) {
    const count = readCborArg(bytes, state, ai);
    if (count === null) return false;
    for (let i = 0; i < count; i++) {
      if (!skipCborItem(bytes, state, depth + 1)) return false;
    }
    return true;
  }
  if (major === 5) {
    const count = readCborArg(bytes, state, ai);
    if (count === null) return false;
    for (let i = 0; i < count; i++) {
      if (!skipCborItem(bytes, state, depth + 1)) return false;
      if (!skipCborItem(bytes, state, depth + 1)) return false;
    }
    return true;
  }
  if (major === 6) {
    if (readCborArg(bytes, state, ai) === null) return false;
    return skipCborItem(bytes, state, depth + 1);
  }
  if (major === 7) {
    if (ai < 24) return true;
    if (ai === 24) {
      if (state.offset + 1 > bytes.length) return false;
      state.offset += 1;
      return true;
    }
    if (ai === 25) {
      if (state.offset + 2 > bytes.length) return false;
      state.offset += 2;
      return true;
    }
    if (ai === 26) {
      if (state.offset + 4 > bytes.length) return false;
      state.offset += 4;
      return true;
    }
    if (ai === 27) {
      if (state.offset + 8 > bytes.length) return false;
      state.offset += 8;
      return true;
    }
    return false;
  }
  return false;
}

function readRawRegionIdFromTcAddress(tcAddress: string): number | null {
  if (!tcAddress.startsWith("tc")) return null;
  const encoded = tcAddress.slice(2);
  if (!/^[A-Za-z0-9_-]+$/.test(encoded) || encoded.length % 4 === 1) {
    return null;
  }
  const padded = encoded
    .replace(/-/g, "+")
    .replace(/_/g, "/")
    .padEnd(Math.ceil(encoded.length / 4) * 4, "=");
  let bytes: Buffer;
  try {
    bytes = Buffer.from(padded, "base64");
  } catch {
    return null;
  }
  if (bytes.length === 0) return null;

  const state = { offset: 0 };
  const initial = bytes[state.offset++];
  if (initial >> 5 !== 5) return null;
  const pairCount = readCborArg(bytes, state, initial & 0x1f);
  if (pairCount === null) return null;

  for (let i = 0; i < pairCount; i++) {
    if (state.offset >= bytes.length) return null;
    const keyMajor = bytes[state.offset] >> 5;
    let key: string | null = null;
    if (keyMajor === 3) {
      key = readCborTextString(bytes, state);
      if (key === null) return null;
    } else if (!skipCborItem(bytes, state)) {
      return null;
    }

    if (key === "i") {
      if (state.offset >= bytes.length) return null;
      const valInitial = bytes[state.offset++];
      const valMajor = valInitial >> 5;
      const arg = readCborArg(bytes, state, valInitial & 0x1f);
      if (arg === null) return null;
      if (valMajor === 0) {
        return arg;
      }
      if (valMajor === 1) {
        return -1 - arg;
      }
      return null;
    }

    if (!skipCborItem(bytes, state)) {
      return null;
    }
  }
  return null;
}

/**
 * Decodes a `tc...` capability address's top-level CBOR map and returns the
 * positive integer DERP `RegionID` stored under key `"i"`, or `null` if absent,
 * non-positive, or malformed.
 */
export function extractRegionIdFromTcAddress(tcAddress: string): number | null {
  const raw = readRawRegionIdFromTcAddress(tcAddress);
  return raw !== null && raw > 0 ? raw : null;
}

/**
 * Returns `true` only when `tcAddress` is a valid CBOR `tc...` map whose
 * explicit `"i"` (`RegionID`) field is `<= 0` (e.g. `-1` unpinned).
 */
export function isUnpinnedTcAddress(tcAddress: string): boolean {
  const raw = readRawRegionIdFromTcAddress(tcAddress);
  return raw !== null && raw <= 0;
}

function isValidPort(port: number): boolean {
  return Number.isInteger(port) && port >= 1 && port <= 65535;
}

function isChildExited(child: TailcatChildProcess): boolean {
  return (
    (child.exitCode !== undefined && child.exitCode !== null) ||
    (child.signalCode !== undefined && child.signalCode !== null)
  );
}

function terminateChildAsync(
  child: TailcatChildProcess,
  graceMs = DEFAULT_STOP_KILL_GRACE_MS,
): Promise<void> {
  if (isChildExited(child)) {
    return Promise.resolve();
  }

  return new Promise<void>((resolve) => {
    let done = false;
    let killTimer: NodeJS.Timeout | null = null;

    const finish = () => {
      if (done) return;
      done = true;
      if (killTimer) {
        clearTimeout(killTimer);
        killTimer = null;
      }
      child.removeListener("exit", onExit);
      child.removeListener("close", onExit);
      child.removeListener("error", onError);
      resolve();
    };

    const onExit = () => finish();
    const onError = () => finish();

    child.once("exit", onExit);
    child.once("close", onExit);
    child.once("error", onError);

    try {
      child.kill("SIGTERM");
    } catch {
      finish();
      return;
    }

    if (isChildExited(child)) {
      finish();
      return;
    }

    killTimer = setTimeout(() => {
      killTimer = null;
      if (!isChildExited(child)) {
        try {
          child.kill("SIGKILL");
        } catch {
          // ignore kill errors
        }
      }
    }, graceMs);
    killTimer.unref?.();
  });
}

function terminateChildImmediate(child: TailcatChildProcess): void {
  void terminateChildAsync(child);
}

function defaultAllocateLocalPort(): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port =
        typeof address === "object" && address !== null ? address.port : 0;
      server.close((closeErr) => {
        if (closeErr) {
          reject(closeErr);
        } else if (!port) {
          reject(new Error("Failed to allocate local loopback port"));
        } else {
          resolve(port);
        }
      });
    });
  });
}

export type TailcatHostSidecarOptions = {
  binaryPath?: string;
  spawnFn?: TailcatSpawnFn;
  logger?: ListenTogetherLogger;
};

export type TailcatHostSidecarStartOptions = {
  localPort: number;
  remotePort?: number;
  derpMapUrl?: string | null;
  stateDir?: string | null;
  timeoutMs?: number;
};

/**
 * Manages the host-side `tailcat serve --log <localPort>` sidecar process
 * and parses its `tc...` capability address.
 */
export class TailcatHostSidecar {
  private readonly binaryPath?: string;
  private readonly spawnFn: TailcatSpawnFn;
  private readonly hasCustomSpawn: boolean;
  private readonly logger: ListenTogetherLogger;
  private child: TailcatChildProcess | null = null;
  private genkeyChild: TailcatChildProcess | null = null;
  private wasmClient: TailcatWasmWorkerClient | null = null;
  private stopPromise: Promise<void> | null = null;

  constructor(options: TailcatHostSidecarOptions = {}) {
    this.binaryPath = options.binaryPath;
    this.hasCustomSpawn = Boolean(options.spawnFn);
    this.spawnFn =
      options.spawnFn ??
      ((command, args, spawnOpts) => nodeSpawn(command, args, spawnOpts));
    this.logger = options.logger ?? noopLogger;
  }

  public async start(
    options: TailcatHostSidecarStartOptions,
  ): Promise<{ tcAddress: string; remotePort: number }> {
    if (this.child || this.wasmClient) {
      throw new Error("TailcatHostSidecar already started");
    }
    if (!isValidPort(options.localPort)) {
      throw new Error(
        `Invalid localPort for tailcat serve: ${options.localPort}`,
      );
    }

    const wasmRuntime = resolveWasmRuntimeForCall({
      binaryPath: this.binaryPath,
      hasCustomSpawn: this.hasCustomSpawn,
    });
    if (wasmRuntime) {
      return this.startWasm(options, wasmRuntime);
    }

    const bin = this.binaryPath ?? resolveTailcatBinary();
    if (!bin) {
      throw new Error("Tailcat binary not found");
    }

    const timeoutMs = options.timeoutMs ?? DEFAULT_SIDECAR_START_TIMEOUT_MS;
    const env: NodeJS.ProcessEnv = { ...process.env };
    if (options.derpMapUrl) {
      if (!isAllowedSignalingUrl(options.derpMapUrl, false, this.logger)) {
        throw new Error("Invalid Tailcat DERP map URL");
      }
      env.TAILCAT_DERPMAP_URL = options.derpMapUrl;
    }

    let keyArg = "--key=new";
    let keyFile: string | null = null;
    if (options.stateDir) {
      try {
        fs.mkdirSync(options.stateDir, { recursive: true, mode: 0o700 });
        try {
          fs.chmodSync(options.stateDir, 0o700);
        } catch {
          // ignore chmod failures on non-POSIX filesystems
        }
        keyFile = path.join(options.stateDir, "host.private.json");
        if (!fs.existsSync(keyFile)) {
          const genkeyFile = keyFile;
          const runGenkey = (genArgs: string[]) =>
            new Promise<void>((resolveGen, rejectGen) => {
              const gk = execFile(
                bin,
                genArgs,
                { env, timeout: 30_000, windowsHide: true },
                (err) => {
                  if (this.genkeyChild === gk) this.genkeyChild = null;
                  if (err) rejectGen(err);
                  else resolveGen();
                },
              );
              this.genkeyChild = gk;
            });
          try {
            await runGenkey(["genkey", "--fixed-region", `--key=${genkeyFile}`]);
          } catch {
            await runGenkey(["genkey", `--key=${genkeyFile}`]);
          }
        }
        if (fs.existsSync(keyFile)) {
          try {
            fs.chmodSync(keyFile, 0o600);
          } catch {
            // ignore chmod failures on non-POSIX filesystems
          }
          keyArg = `--key=${keyFile}`;
        }
      } catch (err) {
        keyFile = null;
        this.logger.warn?.(
          "Failed to prepare persistent Tailcat key; falling back to --key=new",
          { error: err instanceof Error ? err.message : String(err) },
        );
      }
    }
    const remotePort = options.remotePort ?? DEFAULT_TAILCAT_REMOTE_PORT;
    const portArg =
      remotePort === options.localPort
        ? String(options.localPort)
        : `${remotePort}:${options.localPort}`;
    const args = [keyArg, "serve", "--log", portArg];
    this.logger.debug?.("Starting TailcatHostSidecar", {
      localPort: options.localPort,
      remotePort,
      hasDerpMapUrl: Boolean(options.derpMapUrl),
      timeoutMs,
    });

    const child = this.spawnFn(bin, args, {
      env,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    this.child = child;

    return new Promise<{ tcAddress: string; remotePort: number }>(
      (resolve, reject) => {
        let settled = false;
        let stdoutBuf = "";
        let stderrBuf = "";
        let timeoutTimer: NodeJS.Timeout | null = null;

        const appendAndScan = (
          prev: string,
          chunk: Buffer | string,
        ): string => {
          const text =
            typeof chunk === "string" ? chunk : chunk.toString("utf8");
          const next = (prev + text).slice(-MAX_OUTPUT_BUFFER_CHARS);
          const match = TAILCAT_ADDR_RE.exec(next);
          if (match) {
            onFound(match[0]);
          }
          return next;
        };

        const onStdoutData = (chunk: Buffer | string) => {
          stdoutBuf = appendAndScan(stdoutBuf, chunk);
        };

        const onStderrData = (chunk: Buffer | string) => {
          stderrBuf = appendAndScan(stderrBuf, chunk);
        };

        const cleanupStartup = () => {
          if (timeoutTimer) {
            clearTimeout(timeoutTimer);
            timeoutTimer = null;
          }
          child.stdout?.removeListener("data", onStdoutData);
          child.stderr?.removeListener("data", onStderrData);
          child.removeListener("error", onStartupError);
          child.removeListener("exit", onStartupExit);
          child.removeListener("close", onStartupExit);
        };

        const onFound = (tcAddress: string) => {
          if (settled) return;
          settled = true;
          cleanupStartup();

          if (keyFile && fs.existsSync(keyFile)) {
            try {
              const rawKey = fs.readFileSync(keyFile, "utf8");
              const savedRegionId = extractPersistedKeyRegionId(rawKey);
              if (savedRegionId !== null && savedRegionId <= 0) {
                const regionId = extractRegionIdFromTcAddress(tcAddress);
                if (regionId !== null && regionId > 0) {
                  const parsed = JSON.parse(rawKey) as {
                    Public?: Record<string, unknown>;
                  };
                  if (parsed?.Public && typeof parsed.Public === "object") {
                    parsed.Public.RegionID = regionId;
                    fs.writeFileSync(
                      keyFile,
                      `${JSON.stringify(parsed, null, 2)}\n`,
                      { encoding: "utf8", mode: 0o600 },
                    );
                    try {
                      fs.chmodSync(keyFile, 0o600);
                    } catch {
                      // ignore chmod failures on non-POSIX filesystems
                    }
                    this.logger.info?.("Pinned legacy Tailcat host key region", {
                      regionId,
                    });
                  }
                }
              }
            } catch (err) {
              this.logger.warn?.("Failed to pin legacy Tailcat host key region", {
                error: err instanceof Error ? err.message : String(err),
              });
            }
          }

          child.on("error", (err) => {
            this.logger.warn?.("TailcatHostSidecar process error", {
              error: redactInviteUrl(err.message),
            });
          });
          child.once("exit", (code, sig) => {
            if (this.child === child) {
              this.child = null;
            }
            this.logger.debug?.("TailcatHostSidecar exited", {
              code,
              signal: sig,
            });
          });

          this.logger.info?.("TailcatHostSidecar ready", {
            remotePort,
          });
          resolve({ tcAddress, remotePort });
        };

        const fail = (err: Error, killProcess: boolean) => {
          if (settled) return;
          settled = true;
          cleanupStartup();
          if (this.child === child) {
            this.child = null;
          }
          if (killProcess) {
            terminateChildImmediate(child);
          }
          reject(err);
        };

        const onStartupError = (err: Error) => {
          this.logger.warn?.("TailcatHostSidecar failed to spawn", {
            error: redactInviteUrl(err.message),
          });
          fail(err, false);
        };

        const onStartupExit = (
          code: number | null,
          sig: NodeJS.Signals | null,
        ) => {
          this.logger.warn?.(
            "TailcatHostSidecar exited before publishing address",
            {
              code,
              signal: sig,
            },
          );
          fail(
            new Error(
              `Tailcat sidecar exited before publishing address (code=${code ?? "null"}, signal=${sig ?? "null"})`,
            ),
            false,
          );
        };

        child.stdout?.on("data", onStdoutData);
        child.stderr?.on("data", onStderrData);
        child.once("error", onStartupError);
        child.once("exit", onStartupExit);
        child.once("close", onStartupExit);

        if (timeoutMs > 0) {
          timeoutTimer = setTimeout(() => {
            this.logger.warn?.("TailcatHostSidecar start timed out", {
              timeoutMs,
            });
            fail(
              new Error(`Tailcat sidecar timed out after ${timeoutMs} ms`),
              true,
            );
          }, timeoutMs);
        }
      },
    );
  }

  private async startWasm(
    options: TailcatHostSidecarStartOptions,
    wasmRuntime: { assets: TailcatWasmAssets; workerPath: string },
  ): Promise<{ tcAddress: string; remotePort: number }> {
    if (
      options.derpMapUrl &&
      !isAllowedSignalingUrl(options.derpMapUrl, false, this.logger)
    ) {
      throw new Error("Invalid Tailcat DERP map URL");
    }

    const timeoutMs = options.timeoutMs ?? DEFAULT_SIDECAR_START_TIMEOUT_MS;
    const remotePort = options.remotePort ?? DEFAULT_TAILCAT_REMOTE_PORT;

    let privateKey: string | undefined;
    let keyFile: string | null = null;
    if (options.stateDir) {
      try {
        fs.mkdirSync(options.stateDir, { recursive: true, mode: 0o700 });
        try {
          fs.chmodSync(options.stateDir, 0o700);
        } catch {
          // ignore on non-POSIX filesystems
        }
        keyFile = path.join(options.stateDir, "host.private.json");
        if (fs.existsSync(keyFile)) {
          privateKey = fs.readFileSync(keyFile, "utf8");
        }
      } catch (err) {
        this.logger.warn?.(
          "Failed to prepare persistent Tailcat WASM key; using ephemeral key",
          { error: err instanceof Error ? err.message : String(err) },
        );
      }
    }

    const client = new TailcatWasmWorkerClient(
      wasmRuntime.assets,
      wasmRuntime.workerPath,
      undefined,
      this.logger,
    );
    this.wasmClient = client;

    try {
      const savedRegionId = extractPersistedKeyRegionId(privateKey);
      let res: {
        addr: string;
        privateKeyJSON: string;
      };

      if (savedRegionId !== null && savedRegionId > 0 && privateKey) {
        try {
          res = await client.request<{
            addr: string;
            privateKeyJSON: string;
          }>(
            {
              type: "listen",
              derpMapUrl: resolveWasmFullDerpMapUrl(options.derpMapUrl),
              localPort: options.localPort,
              privateKey,
              timeoutMs,
            },
            timeoutMs + 5_000,
          );
        } catch (err) {
          this.logger.warn?.(
            "Persisted Tailcat WASM region failed to expand; re-selecting optimal region",
            {
              regionId: savedRegionId,
              error: redactInviteUrl(
                err instanceof Error ? err.message : String(err),
              ),
            },
          );
          const resetPrivateKey = clearPersistedKeyRegionId(privateKey) ?? undefined;
          const derpMapUrl = await resolveWasmDerpMapUrl(
            options.derpMapUrl,
            this.logger,
          );
          res = await client.request<{
            addr: string;
            privateKeyJSON: string;
          }>(
            {
              type: "listen",
              derpMapUrl,
              localPort: options.localPort,
              privateKey: resetPrivateKey,
              timeoutMs,
            },
            timeoutMs + 5_000,
          );
        }
      } else {
        const derpMapUrl = await resolveWasmDerpMapUrl(
          options.derpMapUrl,
          this.logger,
        );
        res = await client.request<{
          addr: string;
          privateKeyJSON: string;
        }>(
          {
            type: "listen",
            derpMapUrl,
            localPort: options.localPort,
            privateKey,
            timeoutMs,
          },
          timeoutMs + 5_000,
        );
      }

      if (!TAILCAT_ADDR_STRICT_RE.test(res.addr)) {
        throw new Error("Invalid Tailcat capability address returned by WASM");
      }

      if (keyFile && res.privateKeyJSON && res.privateKeyJSON !== privateKey) {
        try {
          fs.writeFileSync(keyFile, res.privateKeyJSON, {
            encoding: "utf8",
            mode: 0o600,
          });
          try {
            fs.chmodSync(keyFile, 0o600);
          } catch {
            // ignore on non-POSIX filesystems
          }
        } catch (err) {
          this.logger.warn?.("Failed to persist Tailcat WASM private key", {
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }

      this.logger.info?.("TailcatHostSidecar ready (WASM)", {
        remotePort,
      });
      return { tcAddress: res.addr, remotePort };
    } catch (err) {
      if (this.wasmClient === client) {
        this.wasmClient = null;
      }
      await client.terminate();
      throw err;
    }
  }

  public stop(): Promise<void> {
    if (this.genkeyChild) {
      const gk = this.genkeyChild;
      this.genkeyChild = null;
      terminateChildImmediate(gk);
    }
    if (this.stopPromise) {
      return this.stopPromise;
    }
    const wasmClient = this.wasmClient;
    this.wasmClient = null;
    const child = this.child;
    this.child = null;
    if (!child && !wasmClient) {
      return Promise.resolve();
    }

    const tasks: Promise<void>[] = [];
    if (wasmClient) {
      tasks.push(wasmClient.terminate());
    }
    if (child) {
      tasks.push(terminateChildAsync(child, DEFAULT_STOP_KILL_GRACE_MS));
    }

    const promise = Promise.all(tasks)
      .then(() => undefined)
      .finally(() => {
        if (this.stopPromise === promise) {
          this.stopPromise = null;
        }
      });
    this.stopPromise = promise;
    return promise;
  }
}

export type TailcatWsTransportOptions = {
  tcAddress: string;
  remotePort: number;
  derpMapUrl?: string | null;
  timeoutMs?: number;
  binaryPath?: string;
  spawnFn?: TailcatSpawnFn;
  createWebSocket?: DirectWebSocketFactory;
  allocateLocalPort?: () => Promise<number>;
  logger?: ListenTogetherLogger;
};

/**
 * Guest-side Tailcat WebSocket transport implementing `ITransport`.
 * Spawns `tailcat forward <tcAddress> <localPort>:<remotePort>` and connects
 * a `ws` WebSocket over loopback to `ws://127.0.0.1:<localPort>/`.
 */
export class TailcatWsTransport implements ITransport {
  public readonly mode = "tailcat" as const;
  private readonly tcAddress: string;
  private readonly remotePort: number;
  private readonly derpMapUrl?: string | null;
  private readonly timeoutMs: number;
  private readonly binaryPath?: string;
  private readonly spawnFn: TailcatSpawnFn;
  private readonly hasCustomSpawn: boolean;
  private readonly createWebSocket?: DirectWebSocketFactory;
  private readonly allocateLocalPort: () => Promise<number>;
  private readonly logger: ListenTogetherLogger;

  private activeController: AbortController | null = null;
  private activeChild: TailcatChildProcess | null = null;
  private activeWasmClient: TailcatWasmWorkerClient | null = null;
  private activeConn: TransportConnection | null = null;

  constructor(options: TailcatWsTransportOptions) {
    this.tcAddress = options.tcAddress;
    this.remotePort = options.remotePort;
    this.derpMapUrl = options.derpMapUrl;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_FORWARD_TIMEOUT_MS;
    this.binaryPath = options.binaryPath;
    this.hasCustomSpawn = Boolean(options.spawnFn);
    this.spawnFn =
      options.spawnFn ??
      ((command, args, spawnOpts) => nodeSpawn(command, args, spawnOpts));
    this.createWebSocket = options.createWebSocket;
    this.allocateLocalPort =
      options.allocateLocalPort ?? defaultAllocateLocalPort;
    this.logger = options.logger ?? noopLogger;
  }

  public async connect(signal?: AbortSignal): Promise<TransportConnection> {
    if (signal?.aborted) {
      throw new Error("Tailcat WebSocket connection aborted");
    }
    if (!TAILCAT_ADDR_STRICT_RE.test(this.tcAddress)) {
      throw new Error("Invalid Tailcat capability address");
    }
    if (!isValidPort(this.remotePort)) {
      throw new Error(`Invalid Tailcat remote port: ${this.remotePort}`);
    }

    const wasmRuntime = resolveWasmRuntimeForCall({
      binaryPath: this.binaryPath,
      hasCustomSpawn: this.hasCustomSpawn,
    });
    if (wasmRuntime) {
      return this.connectWasm(wasmRuntime, signal);
    }

    const bin = this.binaryPath ?? resolveTailcatBinary();
    if (!bin) {
      throw new Error("Tailcat binary not found");
    }

    const controller = new AbortController();
    this.activeController = controller;
    const onExternalAbort = () => controller.abort();
    signal?.addEventListener("abort", onExternalAbort, { once: true });

    let child: TailcatChildProcess | null = null;

    try {
      const localPort = await this.allocateLocalPort();
      if (controller.signal.aborted) {
        throw new Error("Tailcat WebSocket connection aborted");
      }
      if (!isValidPort(localPort)) {
        throw new Error(`Invalid allocated local port: ${localPort}`);
      }

      const env: NodeJS.ProcessEnv = { ...process.env };
      if (this.derpMapUrl) {
        if (!isAllowedSignalingUrl(this.derpMapUrl, false, this.logger)) {
          throw new Error("Invalid Tailcat DERP map URL");
        }
        env.TAILCAT_DERPMAP_URL = this.derpMapUrl;
      }

      const args = [
        "--key=new",
        "forward",
        this.tcAddress,
        `${localPort}:${this.remotePort}`,
      ];
      child = this.spawnFn(bin, args, {
        env,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
      this.activeChild = child;

      const ws = await this.connectForwarderWebSocket(
        child,
        localPort,
        controller.signal,
      );

      if (controller.signal.aborted) {
        try {
          ws.terminate();
        } catch {
          // ignore
        }
        throw new Error("Tailcat WebSocket connection aborted");
      }

      const conn = this.wrapTailcatWebSocket(ws, child);
      this.activeConn = conn;
      return conn;
    } catch (err) {
      if (child) {
        if (this.activeChild === child) {
          this.activeChild = null;
        }
        terminateChildImmediate(child);
      }
      throw err;
    } finally {
      signal?.removeEventListener("abort", onExternalAbort);
      if (this.activeController === controller) {
        this.activeController = null;
      }
    }
  }

  private connectForwarderWebSocket(
    child: TailcatChildProcess,
    localPort: number,
    signal: AbortSignal,
  ): Promise<WebSocket> {
    const wsUrl = `ws://127.0.0.1:${localPort}/`;
    const makeWs =
      this.createWebSocket ?? ((url, opts) => new WebSocket(url, opts));
    const deadlineMs =
      this.timeoutMs > 0 ? Date.now() + this.timeoutMs : Infinity;

    return new Promise<WebSocket>((resolve, reject) => {
      let settled = false;
      let currentWs: WebSocket | null = null;
      let retryTimer: NodeJS.Timeout | null = null;
      let totalTimer: NodeJS.Timeout | null = null;

      const cleanupAll = () => {
        if (retryTimer) {
          clearTimeout(retryTimer);
          retryTimer = null;
        }
        if (totalTimer) {
          clearTimeout(totalTimer);
          totalTimer = null;
        }
        signal.removeEventListener("abort", onAbort);
        child.removeListener("error", onChildError);
        child.removeListener("exit", onChildExit);
        child.removeListener("close", onChildExit);
      };

      const fail = (err: Error) => {
        if (settled) return;
        settled = true;
        cleanupAll();
        if (currentWs) {
          try {
            currentWs.terminate();
          } catch {
            // ignore
          }
          currentWs = null;
        }
        reject(err);
      };

      const onAbort = () => {
        this.logger.debug?.("Tailcat WebSocket connection aborted", {
          remoteLabel: "tailcat:redacted",
        });
        fail(new Error("Tailcat WebSocket connection aborted"));
      };

      const onChildError = (err: Error) => {
        this.logger.warn?.("Tailcat forwarder spawn error", {
          error: redactInviteUrl(err.message),
        });
        fail(err);
      };

      const onChildExit = (code: number | null, sig: NodeJS.Signals | null) => {
        this.logger.warn?.("Tailcat forwarder exited before WebSocket opened", {
          code,
          signal: sig,
        });
        fail(
          new Error(
            `Tailcat forwarder exited before WebSocket opened (code=${code ?? "null"}, signal=${sig ?? "null"})`,
          ),
        );
      };

      signal.addEventListener("abort", onAbort, { once: true });
      child.once("error", onChildError);
      child.once("exit", onChildExit);
      child.once("close", onChildExit);

      if (this.timeoutMs > 0) {
        totalTimer = setTimeout(() => {
          this.logger.warn?.("Tailcat WebSocket connection timed out", {
            timeoutMs: this.timeoutMs,
          });
          fail(
            new Error(`Tailcat WebSocket timeout after ${this.timeoutMs} ms`),
          );
        }, this.timeoutMs);
      }

      const attemptConnect = () => {
        if (settled) return;
        if (signal.aborted) {
          onAbort();
          return;
        }
        if (isChildExited(child)) {
          onChildExit(child.exitCode ?? null, child.signalCode ?? null);
          return;
        }

        const remainingMs = Math.max(50, deadlineMs - Date.now());
        const ws = makeWs(wsUrl, {
          handshakeTimeout: this.timeoutMs > 0 ? remainingMs : undefined,
          followRedirects: false,
          maxRedirects: 0,
          skipUTF8Validation: true,
        });
        currentWs = ws;

        const cleanupAttempt = () => {
          ws.removeListener("open", onOpen);
          ws.removeListener("error", onError);
          ws.removeListener("close", onClose);
        };

        const scheduleRetry = (err: Error) => {
          cleanupAttempt();
          try {
            ws.terminate();
          } catch {
            // ignore
          }
          if (currentWs === ws) {
            currentWs = null;
          }
          if (settled) return;
          if (this.timeoutMs > 0 && Date.now() >= deadlineMs) {
            fail(err);
            return;
          }
          retryTimer = setTimeout(() => {
            retryTimer = null;
            attemptConnect();
          }, FORWARD_CONNECT_RETRY_MS);
        };

        const onOpen = () => {
          if (settled) {
            cleanupAttempt();
            try {
              ws.terminate();
            } catch {
              // ignore
            }
            return;
          }
          settled = true;
          cleanupAttempt();
          cleanupAll();
          ws.on("error", () => {});
          resolve(ws);
        };

        const onError = (err: Error) => {
          const code = (err as NodeJS.ErrnoException).code;
          if (
            code === "ECONNREFUSED" ||
            code === "ECONNRESET" ||
            /ECONNREFUSED|ECONNRESET/i.test(err.message)
          ) {
            scheduleRetry(err);
            return;
          }
          cleanupAttempt();
          fail(err);
        };

        const onClose = (code: number) => {
          cleanupAttempt();
          if (settled) return;
          if (
            (this.timeoutMs <= 0 || Date.now() < deadlineMs) &&
            !isChildExited(child)
          ) {
            scheduleRetry(
              new Error(
                `Tailcat forwarder closed socket before open (${code})`,
              ),
            );
            return;
          }
          fail(new Error(`Tailcat WebSocket closed before open (${code})`));
        };

        ws.once("open", onOpen);
        ws.once("error", onError);
        ws.once("close", onClose);
      };

      attemptConnect();
    });
  }

  private wrapTailcatWebSocket(
    ws: WebSocket,
    child: TailcatChildProcess,
  ): TransportConnection {
    const id = `tailcat-${crypto.randomUUID()}`;

    const stopForwarder = () => {
      if (this.activeChild === child) {
        this.activeChild = null;
      }
      child.removeListener("exit", onChildExitAfterOpen);
      child.removeListener("error", onChildErrorAfterOpen);
      terminateChildImmediate(child);
    };

    const { conn, emitError } = createTransportConnection(ws, {
      id,
      mode: "tailcat",
      remoteLabel: "tailcat:redacted",
      onClose: stopForwarder,
    });

    const onChildExitAfterOpen = () => {
      if (this.activeChild === child) {
        this.activeChild = null;
      }
      if (
        ws.readyState === WebSocket.OPEN ||
        ws.readyState === WebSocket.CONNECTING
      ) {
        ws.terminate();
      }
    };

    const onChildErrorAfterOpen = (err: Error) => {
      emitError(err);
      onChildExitAfterOpen();
    };

    child.once("exit", onChildExitAfterOpen);
    child.on("error", onChildErrorAfterOpen);

    return conn;
  }

  private async connectWasm(
    wasmRuntime: { assets: TailcatWasmAssets; workerPath: string },
    signal?: AbortSignal,
  ): Promise<TransportConnection> {
    if (
      this.derpMapUrl &&
      !isAllowedSignalingUrl(this.derpMapUrl, false, this.logger)
    ) {
      throw new Error("Invalid Tailcat DERP map URL");
    }

    const controller = new AbortController();
    this.activeController = controller;
    const onExternalAbort = () => controller.abort();
    signal?.addEventListener("abort", onExternalAbort, { once: true });

    let wasmClient: TailcatWasmWorkerClient | null = null;
    try {
      const derpMapUrl = resolveWasmFullDerpMapUrl(this.derpMapUrl);
      if (controller.signal.aborted) {
        throw new Error("Tailcat WebSocket connection aborted");
      }

      wasmClient = new TailcatWasmWorkerClient(
        wasmRuntime.assets,
        wasmRuntime.workerPath,
        undefined,
        this.logger,
      );
      this.activeWasmClient = wasmClient;

      const { localPort } = await wasmClient.request<{
        forwardId: number;
        localPort: number;
      }>(
        {
          type: "startForward",
          tcAddress: this.tcAddress,
          remotePort: this.remotePort,
          derpMapUrl,
          timeoutMs: this.timeoutMs,
        },
        this.timeoutMs + 2_000,
        controller.signal,
      );

      if (controller.signal.aborted) {
        throw new Error("Tailcat WebSocket connection aborted");
      }

      const makeWs =
        this.createWebSocket ?? ((url, opts) => new WebSocket(url, opts));
      const ws = await new Promise<WebSocket>((resolve, reject) => {
        const socket = makeWs(`ws://127.0.0.1:${localPort}/`, {
          handshakeTimeout: this.timeoutMs > 0 ? this.timeoutMs : 10_000,
          followRedirects: false,
          maxRedirects: 0,
          skipUTF8Validation: true,
        });
        let settled = false;
        const onAbort = () => {
          if (settled) return;
          settled = true;
          socket.on("error", () => {});
          try {
            socket.terminate();
          } catch {
            // ignore
          }
          reject(new Error("Tailcat WebSocket connection aborted"));
        };
        const cleanup = () => {
          controller.signal.removeEventListener("abort", onAbort);
          socket.off("open", onOpen);
          socket.off("error", onError);
          socket.off("close", onClose);
        };
        const onOpen = () => {
          if (settled) return;
          settled = true;
          cleanup();
          socket.on("error", () => {});
          resolve(socket);
        };
        const onError = (err: Error) => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(err);
        };
        const onClose = (code: number) => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(new Error(`Tailcat WebSocket closed before open (${code})`));
        };
        controller.signal.addEventListener("abort", onAbort, { once: true });
        socket.once("open", onOpen);
        socket.once("error", onError);
        socket.once("close", onClose);
      });

      const activeClient = wasmClient;
      const { conn } = createTransportConnection(ws, {
        id: `tailcat-wasm-${crypto.randomUUID()}`,
        mode: "tailcat",
        remoteLabel: "tailcat:redacted",
        onClose: () => {
          if (this.activeWasmClient === activeClient) {
            this.activeWasmClient = null;
          }
          void activeClient.terminate();
        },
      });
      this.activeConn = conn;
      return conn;
    } catch (err) {
      if (wasmClient) {
        if (this.activeWasmClient === wasmClient) {
          this.activeWasmClient = null;
        }
        void wasmClient.terminate();
      }
      throw err;
    } finally {
      signal?.removeEventListener("abort", onExternalAbort);
      if (this.activeController === controller) {
        this.activeController = null;
      }
    }
  }

  public close(): void {
    this.activeController?.abort();
    this.activeConn?.close();
    if (this.activeWasmClient) {
      const client = this.activeWasmClient;
      this.activeWasmClient = null;
      void client.terminate();
    }
    if (this.activeChild) {
      const child = this.activeChild;
      this.activeChild = null;
      terminateChildImmediate(child);
    }
  }
}

export type ProbeTailcatRoomStatusResult = {
  online: boolean;
  roomId?: string | null;
  roomName?: string | null;
  displayName?: string | null;
  memberCount?: number;
  trackTitle?: string | null;
  positionSec?: number;
  durationSec?: number;
};

/**
 * Probes a friend's Tailcat endpoint (`GET /lt-status`) to check if their room is open.
 */
export async function probeTailcatRoomStatus(options: {
  tcAddress: string;
  remotePort: number;
  derpMapUrl?: string | null;
  timeoutMs?: number;
  binaryPath?: string;
  spawnFn?: TailcatSpawnFn;
  logger?: ListenTogetherLogger;
  signal?: AbortSignal;
}): Promise<ProbeTailcatRoomStatusResult> {
  if (options.signal?.aborted) {
    return { online: false };
  }
  if (!TAILCAT_ADDR_STRICT_RE.test(options.tcAddress) || !isValidPort(options.remotePort)) {
    options.logger?.debug?.("probeTailcatRoomStatus skipped: invalid address or port", {
      hasTcAddress: Boolean(options.tcAddress),
      remotePort: options.remotePort,
    });
    return { online: false };
  }
  if (
    options.derpMapUrl &&
    !isAllowedSignalingUrl(options.derpMapUrl, false, options.logger)
  ) {
    return { online: false };
  }

  const wasmRuntime = resolveWasmRuntimeForCall({
    binaryPath: options.binaryPath,
    hasCustomSpawn: Boolean(options.spawnFn),
  });
  if (wasmRuntime) {
    try {
      const derpMapUrl = resolveWasmFullDerpMapUrl(options.derpMapUrl);
      if (options.signal?.aborted) {
        return { online: false };
      }
      const res = await getDefaultWasmProbePool(options.logger).probe({
        assets: wasmRuntime.assets,
        workerPath: wasmRuntime.workerPath,
        tcAddress: options.tcAddress,
        remotePort: options.remotePort,
        derpMapUrl,
        timeoutMs: options.timeoutMs ?? 4_500,
        signal: options.signal,
      });
      if (res.statusCode !== 200 || !res.body) {
        return { online: false };
      }
      return parseProbeStatusJson(res.body);
    } catch (err) {
      options.logger?.debug?.("probeTailcatRoomStatus (WASM) failed", {
        remotePort: options.remotePort,
        error: redactInviteUrl(err instanceof Error ? err.message : String(err)),
      });
      return { online: false };
    }
  }

  const bin = options.binaryPath ?? resolveTailcatBinary();
  if (!bin) {
    options.logger?.warn?.("probeTailcatRoomStatus failed: tailcat binary not found");
    return { online: false };
  }

  let localPort: number;
  try {
    localPort = await defaultAllocateLocalPort();
  } catch {
    return { online: false };
  }
  if (options.signal?.aborted) {
    return { online: false };
  }

  const env: NodeJS.ProcessEnv = { ...process.env };
  if (options.derpMapUrl) {
    env.TAILCAT_DERPMAP_URL = options.derpMapUrl;
  }

  const spawn = options.spawnFn ?? ((cmd, args, opts) => nodeSpawn(cmd, args, opts));
  const child = spawn(
    bin,
    ["--key=new", "forward", options.tcAddress, `${localPort}:${options.remotePort}`],
    {
      env,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    },
  );

  const timeoutMs = options.timeoutMs ?? 4_500;
  const deadline = Date.now() + timeoutMs;

  return new Promise<ProbeTailcatRoomStatusResult>((resolve) => {
    let settled = false;
    let retryTimer: NodeJS.Timeout | null = null;
    let timeoutTimer: NodeJS.Timeout | null = null;
    let activeReq: http.ClientRequest | null = null;

    const onAbort = () => {
      finish({ online: false });
    };

    const finish = (result: ProbeTailcatRoomStatusResult) => {
      if (settled) return;
      settled = true;
      if (retryTimer) {
        clearTimeout(retryTimer);
        retryTimer = null;
      }
      if (timeoutTimer) {
        clearTimeout(timeoutTimer);
        timeoutTimer = null;
      }
      options.signal?.removeEventListener("abort", onAbort);
      try {
        activeReq?.destroy();
      } catch {
        // ignore
      }
      child.removeListener("error", onChildExit);
      child.removeListener("exit", onChildExit);
      terminateChildImmediate(child);
      resolve(result);
    };

    if (options.signal?.aborted) {
      finish({ online: false });
      return;
    }
    options.signal?.addEventListener("abort", onAbort, { once: true });

    const onChildExit = (code?: number | null) => {
      options.logger?.debug?.("probeTailcatRoomStatus child exited", {
        remotePort: options.remotePort,
        code: code ?? null,
      });
      finish({ online: false });
    };
    child.once("error", (err) => {
      options.logger?.warn?.("probeTailcatRoomStatus spawn error", {
        error: err instanceof Error ? err.message : String(err),
      });
      finish({ online: false });
    });
    child.once("exit", onChildExit);

    timeoutTimer = setTimeout(() => {
      options.logger?.debug?.("probeTailcatRoomStatus timed out", {
        remotePort: options.remotePort,
        timeoutMs,
      });
      finish({ online: false });
    }, timeoutMs);
    timeoutTimer.unref?.();

    const attempt = () => {
      if (settled) return;
      if (Date.now() >= deadline) {
        finish({ online: false });
        return;
      }
      const req = http.get(
        `http://127.0.0.1:${localPort}/lt-status`,
        { timeout: 1500 },
        (res) => {
          if (res.statusCode !== 200) {
            res.destroy();
            finish({ online: false });
            return;
          }
          let raw = "";
          let totalBytes = 0;
          res.setEncoding("utf8");
          res.on("data", (chunk: string) => {
            totalBytes += Buffer.byteLength(chunk, "utf8");
            if (totalBytes > 4096) {
              res.destroy();
              finish({ online: false });
              return;
            }
            raw += chunk;
          });
          res.on("end", () => {
            finish(parseProbeStatusJson(raw));
          });
        },
      );
      activeReq = req;
      req.on("error", () => {
        if (settled) return;
        if (Date.now() + 80 < deadline) {
          retryTimer = setTimeout(attempt, 80);
          retryTimer.unref?.();
        } else {
          finish({ online: false });
        }
      });
      req.on("timeout", () => {
        req.destroy();
      });
    };

    retryTimer = setTimeout(attempt, 40);
    retryTimer.unref?.();
  });
}
