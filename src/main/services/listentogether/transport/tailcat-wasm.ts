import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { Worker } from "node:worker_threads";
import {
  noopLogger,
  redactInviteUrl,
  type ListenTogetherLogger,
} from "~shared/listentogether/logger";

export const DEFAULT_TAILCAT_DERPMAP_URL = "https://tailcat.dev/derpmap.json";
export const DEFAULT_TAILSCALE_DERPMAP_URL = DEFAULT_TAILCAT_DERPMAP_URL;

const DERP_CACHE_TTL_MS = 30 * 60_000;
const DERP_PROBE_TIMEOUT_MS = 2_000;
const MAX_PROBES_PER_WORKER = 30;
const PROBE_WORKER_IDLE_MS = 60_000;

export type TailcatWasmAssets = {
  wasmPath: string;
  wasmExecPath: string;
};

export type ResolveTailcatWasmOptions = {
  envWasm?: string;
  resourcesPath?: string;
  appPath?: string;
  existsSync?: (p: string) => boolean;
};

/**
 * Resolves the bundled `tailcat.wasm(.gz)` + `wasm_exec.js` assets in priority order:
 * 1. `envWasm ?? process.env.YTMD_TAILCAT_WASM`
 * 2. `<resourcesPath>/tailcat.wasm.gz` or `tailcat.wasm`
 * 3. `<appPath>/resources/bin/tailcat.wasm.gz` or `tailcat.wasm`
 */
export function resolveTailcatWasmAssets(
  options: ResolveTailcatWasmOptions = {},
): TailcatWasmAssets | null {
  const existsSync = options.existsSync ?? fs.existsSync;
  const envWasm =
    "envWasm" in options ? options.envWasm : process.env.YTMD_TAILCAT_WASM;
  const resourcesPath =
    "resourcesPath" in options
      ? options.resourcesPath
      : (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
  const appPath = "appPath" in options ? options.appPath : process.cwd();

  const candidates: Array<string | null | undefined> = [
    envWasm || null,
    resourcesPath ? path.join(resourcesPath, "tailcat.wasm.gz") : null,
    resourcesPath ? path.join(resourcesPath, "tailcat.wasm") : null,
    appPath ? path.join(appPath, "resources", "bin", "tailcat.wasm.gz") : null,
    appPath ? path.join(appPath, "resources", "bin", "tailcat.wasm") : null,
  ];

  for (const wasmPath of candidates) {
    if (!wasmPath || !existsSync(wasmPath)) continue;
    const wasmExecPath = path.join(path.dirname(wasmPath), "wasm_exec.js");
    if (existsSync(wasmExecPath)) {
      return { wasmPath, wasmExecPath };
    }
  }
  return null;
}

export function resolveTailcatWasmWorkerPath(
  baseDir = __dirname,
  existsSync: (p: string) => boolean = fs.existsSync,
): string | null {
  const candidates = [
    path.join(baseDir, "tailcat-wasm-worker.cjs"),
    path.join(baseDir, "tailcat-wasm-worker.js"),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return candidate;
    }
  }
  return null;
}

type DerpNode = {
  Name?: string;
  RegionID?: number;
  HostName?: string;
  DERPPort?: number;
};

type DerpRegion = {
  RegionID: number;
  RegionCode?: string;
  RegionName?: string;
  Avoid?: boolean;
  Nodes?: DerpNode[];
};

type DerpMap = {
  Regions?: Record<string, DerpRegion>;
};

let cachedOptimalDerpJson: string | null = null;
let cachedOptimalDerpExpiresAt = 0;
let derpMapServer: http.Server | null = null;
let derpMapServerUrl: string | null = null;
let derpSelectionInFlight: Promise<string> | null = null;

async function probeRegionLatencyMs(
  region: DerpRegion,
  fetchFn: typeof fetch,
): Promise<{ region: DerpRegion; latencyMs: number } | null> {
  const node = region.Nodes?.find((n) => typeof n.HostName === "string" && n.HostName.length > 0);
  if (!node?.HostName) return null;
  const port = node.DERPPort && node.DERPPort !== 443 ? `:${node.DERPPort}` : "";
  const url = `https://${node.HostName}${port}/generate_204`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), DERP_PROBE_TIMEOUT_MS);
  timer.unref?.();
  const start = Date.now();
  try {
    const res = await fetchFn(url, {
      method: "GET",
      signal: controller.signal,
    });
    if (res.status >= 200 && res.status < 400) {
      return { region, latencyMs: Date.now() - start };
    }
    return null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function ensureDerpMapLoopbackServer(): Promise<string> {
  if (derpMapServer && derpMapServerUrl) {
    return derpMapServerUrl;
  }
  const server = http.createServer((_req, res) => {
    const payload = cachedOptimalDerpJson;
    if (!payload) {
      res.writeHead(503);
      res.end();
      return;
    }
    res.writeHead(200, {
      "Content-Type": "application/json",
      "Content-Length": Buffer.byteLength(payload),
    });
    res.end(payload);
  });
  server.unref();

  const url = await new Promise<string>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      const addr = server.address();
      if (typeof addr === "object" && addr && addr.port > 0) {
        resolve(`http://127.0.0.1:${addr.port}/derpmap.json`);
      } else {
        reject(new Error("Failed to bind DERP map loopback server"));
      }
    });
  });

  derpMapServer = server;
  derpMapServerUrl = url;
  return url;
}

export function isAsarPath(filePath: string): boolean {
  return /(?:^|[\\/])[^\\/]+\.asar(?:[\\/]|$)/i.test(filePath);
}

/**
 * Returns the full DERP map URL for WASM clients, status probes, and hosts
 * that already have a pinned `RegionID` in their persisted private key.
 */
export function resolveWasmFullDerpMapUrl(
  customDerpMapUrl?: string | null,
): string {
  return customDerpMapUrl || DEFAULT_TAILCAT_DERPMAP_URL;
}

/**
 * Resolves a single-region optimal DERP map URL for initial WASM host region
 * selection (when no pinned `RegionID` exists yet).
 *
 * Never use this for clients, status probes, or hosts with a valid persisted
 * `RegionID`, because filtering to one region breaks cross-region dialing and
 * causes `Expand` to fail when a host's persisted region differs from the
 * lowest-latency probe result.
 *
 * Since Go's `js/wasm` build stubs `PickBestRegion` (no raw UDP STUN), when no
 * custom `derpMapUrl` is configured we probe Tailcat's default DERP regions
 * over HTTPS `/generate_204` and serve a cached single-region map on loopback
 * so hosts pin to their lowest-latency region. Falls back cleanly to the
 * upstream URL on any failure.
 */
export async function resolveWasmDerpMapUrl(
  customDerpMapUrl?: string | null,
  logger: ListenTogetherLogger = noopLogger,
  fetchFn: typeof fetch = globalThis.fetch,
): Promise<string> {
  if (customDerpMapUrl) {
    return customDerpMapUrl;
  }

  const now = Date.now();
  if (cachedOptimalDerpJson && now < cachedOptimalDerpExpiresAt && derpMapServerUrl) {
    return derpMapServerUrl;
  }

  if (derpSelectionInFlight) {
    return derpSelectionInFlight;
  }

  derpSelectionInFlight = (async () => {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 5_000);
      timer.unref?.();
      let map: DerpMap;
      try {
        const res = await fetchFn(DEFAULT_TAILCAT_DERPMAP_URL, {
          signal: controller.signal,
        });
        if (!res.ok) {
          return DEFAULT_TAILCAT_DERPMAP_URL;
        }
        map = (await res.json()) as DerpMap;
      } finally {
        clearTimeout(timer);
      }

      const regions = Object.values(map.Regions ?? {}).filter(
        (r) => r && !r.Avoid && Array.isArray(r.Nodes) && r.Nodes.length > 0,
      );
      if (regions.length === 0) {
        return DEFAULT_TAILCAT_DERPMAP_URL;
      }

      const probes = await Promise.all(
        regions.map((region) => probeRegionLatencyMs(region, fetchFn)),
      );
      const best = probes
        .filter((p): p is { region: DerpRegion; latencyMs: number } => p !== null)
        .sort((a, b) => a.latencyMs - b.latencyMs)[0];

      if (!best) {
        return DEFAULT_TAILCAT_DERPMAP_URL;
      }

      const filtered: DerpMap = {
        Regions: {
          [String(best.region.RegionID)]: best.region,
        },
      };
      cachedOptimalDerpJson = JSON.stringify(filtered);
      cachedOptimalDerpExpiresAt = Date.now() + DERP_CACHE_TTL_MS;
      const loopbackUrl = await ensureDerpMapLoopbackServer();
      logger.debug?.("Selected optimal Tailcat WASM DERP region", {
        regionId: best.region.RegionID,
        regionCode: best.region.RegionCode,
        latencyMs: best.latencyMs,
      });
      return loopbackUrl;
    } catch {
      return DEFAULT_TAILCAT_DERPMAP_URL;
    } finally {
      derpSelectionInFlight = null;
    }
  })();

  return derpSelectionInFlight;
}

export type WasmWorkerFactory = (
  workerPath: string,
  assets: TailcatWasmAssets,
) => Worker;

type PendingRpc = {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout | null;
};

/**
 * Isolated Worker thread client for a single Tailcat WASM instance.
 * Terminating this client reclaims 100% of WASM linear memory.
 */
export class TailcatWasmWorkerClient {
  private readonly worker: Worker;
  private readonly pending = new Map<number, PendingRpc>();
  private readonly logger: ListenTogetherLogger;
  private nextId = 1;
  private closed = false;

  constructor(
    assets: TailcatWasmAssets,
    workerPath: string,
    workerFactory?: WasmWorkerFactory,
    logger: ListenTogetherLogger = noopLogger,
  ) {
    this.logger = logger;
    if (workerFactory) {
      this.worker = workerFactory(workerPath, assets);
    } else if (isAsarPath(workerPath)) {
      const workerSource = fs.readFileSync(workerPath, "utf8");
      this.worker = new Worker(workerSource, {
        eval: true,
        workerData: {
          wasmPath: assets.wasmPath,
          wasmExecPath: assets.wasmExecPath,
        },
      });
    } else {
      this.worker = new Worker(workerPath, {
        workerData: {
          wasmPath: assets.wasmPath,
          wasmExecPath: assets.wasmExecPath,
        },
      });
    }

    this.worker.on(
      "message",
      (msg: {
        id?: number;
        ok?: boolean;
        result?: unknown;
        error?: string;
        type?: string;
        level?: string;
        message?: string;
      }) => {
        if (msg.type === "log") {
          const safeMessage = redactInviteUrl(msg.message || "Tailcat WASM log");
          const ctx =
            typeof msg.error === "string" && msg.error.length > 0
              ? { error: redactInviteUrl(msg.error) }
              : undefined;
          const level =
            msg.level === "debug" ||
            msg.level === "info" ||
            msg.level === "warn" ||
            msg.level === "error"
              ? msg.level
              : "debug";
          this.logger[level]?.(safeMessage, ctx);
          return;
        }
        if (msg.type === "fatal") {
          this.failAll(new Error(msg.error || "Tailcat WASM worker fatal error"));
          void this.terminate();
          return;
        }
        if (typeof msg.id !== "number") return;
        const entry = this.pending.get(msg.id);
        if (!entry) return;
        this.pending.delete(msg.id);
        if (entry.timer) clearTimeout(entry.timer);
        if (msg.ok) {
          entry.resolve(msg.result);
        } else {
          entry.reject(new Error(msg.error || "Tailcat WASM worker request failed"));
        }
      },
    );

    this.worker.on("error", (err) => {
      this.failAll(err instanceof Error ? err : new Error(String(err)));
    });

    this.worker.on("exit", (code) => {
      this.closed = true;
      this.failAll(
        new Error(`Tailcat WASM worker exited unexpectedly (code=${code})`),
      );
    });
  }

  public get isClosed(): boolean {
    return this.closed;
  }

  public request<T>(
    payload: Record<string, unknown>,
    timeoutMs?: number,
    signal?: AbortSignal,
  ): Promise<T> {
    if (this.closed) {
      return Promise.reject(new Error("Tailcat WASM worker is closed"));
    }
    if (signal?.aborted) {
      return Promise.reject(new Error("Tailcat WASM request aborted"));
    }

    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const onAbort = () => {
        const entry = this.pending.get(id);
        if (!entry) return;
        this.pending.delete(id);
        if (entry.timer) clearTimeout(entry.timer);
        reject(new Error("Tailcat WASM request aborted"));
      };

      const cleanup = () => {
        signal?.removeEventListener("abort", onAbort);
      };

      let timer: NodeJS.Timeout | null = null;
      if (timeoutMs && timeoutMs > 0) {
        timer = setTimeout(() => {
          const entry = this.pending.get(id);
          if (!entry) return;
          this.pending.delete(id);
          cleanup();
          reject(new Error(`Tailcat WASM request timed out after ${timeoutMs}ms`));
        }, timeoutMs);
        timer.unref?.();
      }

      this.pending.set(id, {
        resolve: (val) => {
          cleanup();
          resolve(val as T);
        },
        reject: (err) => {
          cleanup();
          reject(err);
        },
        timer,
      });

      signal?.addEventListener("abort", onAbort, { once: true });
      this.worker.postMessage({ id, ...payload });
    });
  }

  public async terminate(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.failAll(new Error("Tailcat WASM worker terminated"));
    try {
      await this.worker.terminate();
    } catch {
      // ignore
    }
  }

  private failAll(err: Error): void {
    for (const [id, entry] of this.pending) {
      this.pending.delete(id);
      if (entry.timer) clearTimeout(entry.timer);
      entry.reject(err);
    }
  }
}

export type WasmProbePoolOptions = {
  maxProbesPerWorker?: number;
  idleRecycleMs?: number;
  createClient?: (
    assets: TailcatWasmAssets,
    workerPath: string,
  ) => TailcatWasmWorkerClient;
  logger?: ListenTogetherLogger;
};

/**
 * Self-recycling worker pool for friend status probes (`GET /lt-status`).
 *
 * Defense-in-depth: even though our custom Go WASM wrapper releases all js.Func
 * handles on close(), this pool also automatically recycles the Worker after
 * `maxProbesPerWorker` probes or `idleRecycleMs` of inactivity so memory stays
 * strictly bounded regardless of WASM build.
 */
export class WasmTailcatProbePool {
  private readonly maxProbesPerWorker: number;
  private readonly idleRecycleMs: number;
  private readonly createClient: (
    assets: TailcatWasmAssets,
    workerPath: string,
  ) => TailcatWasmWorkerClient;
  private readonly logger: ListenTogetherLogger;

  private client: TailcatWasmWorkerClient | null = null;
  private clientKey: string | null = null;
  private inFlight = 0;
  private completedCount = 0;
  private idleTimer: NodeJS.Timeout | null = null;
  private recycleCount = 0;

  constructor(options: WasmProbePoolOptions = {}) {
    this.maxProbesPerWorker =
      options.maxProbesPerWorker ?? MAX_PROBES_PER_WORKER;
    this.idleRecycleMs = options.idleRecycleMs ?? PROBE_WORKER_IDLE_MS;
    this.logger = options.logger ?? noopLogger;
    this.createClient =
      options.createClient ??
      ((assets, workerPath) =>
        new TailcatWasmWorkerClient(assets, workerPath, undefined, this.logger));
  }

  public getStats(): {
    active: boolean;
    inFlight: number;
    completedCount: number;
    recycleCount: number;
  } {
    return {
      active: Boolean(this.client && !this.client.isClosed),
      inFlight: this.inFlight,
      completedCount: this.completedCount,
      recycleCount: this.recycleCount,
    };
  }

  public async probe(options: {
    assets: TailcatWasmAssets;
    workerPath: string;
    tcAddress: string;
    remotePort: number;
    derpMapUrl: string;
    timeoutMs: number;
    signal?: AbortSignal;
  }): Promise<{ statusCode: number; body: string }> {
    this.clearIdleTimer();

    const key = `${options.assets.wasmPath}|${options.workerPath}`;
    if (!this.client || this.client.isClosed || this.clientKey !== key) {
      await this.recycleInternal();
      this.client = this.createClient(options.assets, options.workerPath);
      this.clientKey = key;
      this.completedCount = 0;
    }

    const activeClient = this.client;
    this.inFlight += 1;
    try {
      return await activeClient.request<{ statusCode: number; body: string }>(
        {
          type: "probe",
          tcAddress: options.tcAddress,
          remotePort: options.remotePort,
          derpMapUrl: options.derpMapUrl,
          timeoutMs: options.timeoutMs,
        },
        options.timeoutMs + 2_000,
        options.signal,
      );
    } finally {
      this.inFlight = Math.max(0, this.inFlight - 1);
      this.completedCount += 1;
      if (this.inFlight === 0) {
        if (this.completedCount >= this.maxProbesPerWorker) {
          this.logger.debug?.("Recycling Tailcat WASM probe worker (threshold reached)", {
            completedCount: this.completedCount,
          });
          void this.recycleInternal();
        } else {
          this.scheduleIdleRecycle();
        }
      }
    }
  }

  public async dispose(): Promise<void> {
    this.clearIdleTimer();
    await this.recycleInternal();
  }

  private clearIdleTimer(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  private scheduleIdleRecycle(): void {
    this.clearIdleTimer();
    if (this.idleRecycleMs <= 0) return;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      if (this.inFlight === 0 && this.client) {
        this.logger.debug?.("Recycling idle Tailcat WASM probe worker");
        void this.recycleInternal();
      }
    }, this.idleRecycleMs);
    this.idleTimer.unref?.();
  }

  private async recycleInternal(): Promise<void> {
    const prev = this.client;
    this.client = null;
    this.clientKey = null;
    this.completedCount = 0;
    if (prev) {
      this.recycleCount += 1;
      await prev.terminate();
    }
  }
}

let defaultProbePool: WasmTailcatProbePool | null = null;

export function getDefaultWasmProbePool(
  logger?: ListenTogetherLogger,
): WasmTailcatProbePool {
  if (!defaultProbePool) {
    defaultProbePool = new WasmTailcatProbePool({ logger });
  }
  return defaultProbePool;
}

export async function disposeTailcatWasmRuntime(): Promise<void> {
  if (defaultProbePool) {
    await defaultProbePool.dispose();
    defaultProbePool = null;
  }
  if (derpMapServer) {
    try {
      derpMapServer.close();
    } catch {
      // ignore
    }
    derpMapServer = null;
    derpMapServerUrl = null;
  }
  cachedOptimalDerpJson = null;
  cachedOptimalDerpExpiresAt = 0;
}
