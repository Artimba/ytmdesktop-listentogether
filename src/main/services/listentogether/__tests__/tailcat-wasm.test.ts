import { EventEmitter } from "node:events";
import path from "node:path";
import type { Worker } from "node:worker_threads";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_TAILCAT_DERPMAP_URL,
  DEFAULT_TAILSCALE_DERPMAP_URL,
  disposeTailcatWasmRuntime,
  isAsarPath,
  resolveTailcatWasmAssets,
  resolveWasmDerpMapUrl,
  resolveWasmFullDerpMapUrl,
  TailcatWasmWorkerClient,
  WasmTailcatProbePool,
} from "../transport/tailcat-wasm";

describe("tailcat-wasm", () => {
  afterEach(async () => {
    await disposeTailcatWasmRuntime();
  });

  describe("resolveTailcatWasmAssets", () => {
    it("resolves envWasm when both wasm and sibling wasm_exec.js exist", () => {
      const wasmPath = path.join("/custom", "tailcat.wasm.gz");
      const wasmExecPath = path.join("/custom", "wasm_exec.js");
      const existing = new Set([wasmPath, wasmExecPath]);

      expect(
        resolveTailcatWasmAssets({
          envWasm: wasmPath,
          resourcesPath: "/res",
          appPath: "/app",
          existsSync: (p) => existing.has(p),
        }),
      ).toEqual({ wasmPath, wasmExecPath });
    });

    it("returns null if wasm_exec.js is missing beside wasm asset", () => {
      const wasmPath = path.join("/res", "tailcat.wasm.gz");
      const existing = new Set([wasmPath]);

      expect(
        resolveTailcatWasmAssets({
          envWasm: "",
          resourcesPath: "/res",
          appPath: "/app",
          existsSync: (p) => existing.has(p),
        }),
      ).toBeNull();
    });

    it("prefers resourcesPath over appPath/resources/bin", () => {
      const resWasm = path.join("/res", "tailcat.wasm.gz");
      const resExec = path.join("/res", "wasm_exec.js");
      const appWasm = path.join("/app", "resources", "bin", "tailcat.wasm.gz");
      const appExec = path.join("/app", "resources", "bin", "wasm_exec.js");
      const existing = new Set([resWasm, resExec, appWasm, appExec]);

      expect(
        resolveTailcatWasmAssets({
          envWasm: "",
          resourcesPath: "/res",
          appPath: "/app",
          existsSync: (p) => existing.has(p),
        }),
      ).toEqual({ wasmPath: resWasm, wasmExecPath: resExec });
    });
  });

  describe("WasmTailcatProbePool", () => {
    it("recycles worker once maxProbesPerWorker is reached", async () => {
      const createdClients: Array<{
        isClosed: boolean;
        request: ReturnType<typeof vi.fn>;
        terminate: ReturnType<typeof vi.fn>;
      }> = [];

      const pool = new WasmTailcatProbePool({
        maxProbesPerWorker: 2,
        idleRecycleMs: 60_000,
        createClient: () => {
          const fake = {
            isClosed: false,
            request: vi
              .fn()
              .mockResolvedValue({ statusCode: 200, body: '{"ok":true}' }),
            terminate: vi.fn().mockImplementation(async () => {
              fake.isClosed = true;
            }),
          };
          createdClients.push(fake);
          return fake as unknown as TailcatWasmWorkerClient;
        },
      });

      const probeOpts = {
        assets: { wasmPath: "/a/tailcat.wasm.gz", wasmExecPath: "/a/wasm_exec.js" },
        workerPath: "/a/tailcat-wasm-worker.cjs",
        tcAddress: "tcabcdefghijklmnop",
        remotePort: 47820,
        derpMapUrl: DEFAULT_TAILSCALE_DERPMAP_URL,
        timeoutMs: 2_000,
      };

      await pool.probe(probeOpts);
      expect(createdClients).toHaveLength(1);
      expect(createdClients[0].terminate).not.toHaveBeenCalled();

      // Second probe hits threshold=2 and triggers recycle
      await pool.probe(probeOpts);
      expect(createdClients[0].terminate).toHaveBeenCalledTimes(1);
      expect(pool.getStats().recycleCount).toBe(1);

      // Third probe spawns a fresh worker
      await pool.probe(probeOpts);
      expect(createdClients).toHaveLength(2);
      expect(createdClients[1].terminate).not.toHaveBeenCalled();

      await pool.dispose();
      expect(createdClients[1].terminate).toHaveBeenCalledTimes(1);
    });

    it("recycles idle worker after idleRecycleMs", async () => {
      vi.useFakeTimers();
      try {
        const terminated = vi.fn().mockResolvedValue(undefined);
        const pool = new WasmTailcatProbePool({
          maxProbesPerWorker: 10,
          idleRecycleMs: 500,
          createClient: () =>
            ({
              isClosed: false,
              request: vi
                .fn()
                .mockResolvedValue({ statusCode: 200, body: '{"ok":true}' }),
              terminate: terminated,
            }) as unknown as TailcatWasmWorkerClient,
        });

        await pool.probe({
          assets: { wasmPath: "/a/tailcat.wasm.gz", wasmExecPath: "/a/wasm_exec.js" },
          workerPath: "/a/tailcat-wasm-worker.cjs",
          tcAddress: "tcabcdefghijklmnop",
          remotePort: 47820,
          derpMapUrl: DEFAULT_TAILSCALE_DERPMAP_URL,
          timeoutMs: 2_000,
        });

        expect(terminated).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(600);
        expect(terminated).toHaveBeenCalledTimes(1);
      } finally {
        vi.useRealTimers();
      }
    });
  });

  describe("resolveWasmDerpMapUrl", () => {
    it("uses https://tailcat.dev/derpmap.json as default DERP map URL", () => {
      expect(DEFAULT_TAILCAT_DERPMAP_URL).toBe("https://tailcat.dev/derpmap.json");
      expect(DEFAULT_TAILSCALE_DERPMAP_URL).toBe(DEFAULT_TAILCAT_DERPMAP_URL);
      expect(resolveWasmFullDerpMapUrl()).toBe("https://tailcat.dev/derpmap.json");
      expect(resolveWasmFullDerpMapUrl("https://custom.example/derp.json")).toBe(
        "https://custom.example/derp.json",
      );
    });

    it("returns custom derpMapUrl unchanged", async () => {
      const url = await resolveWasmDerpMapUrl("https://derp.example.com/map.json");
      expect(url).toBe("https://derp.example.com/map.json");
    });

    it("selects fastest region and serves filtered single-region DERP map on loopback", async () => {
      const mockMap = {
        Regions: {
          "301": {
            RegionID: 301,
            RegionCode: "nyc",
            Nodes: [{ HostName: "derp301.example.com" }],
          },
          "302": {
            RegionID: 302,
            RegionCode: "fra",
            Nodes: [{ HostName: "derp302.example.com" }],
          },
        },
      };

      const fakeFetch = vi.fn(async (input: string | URL | Request) => {
        const url = String(input);
        if (url === DEFAULT_TAILCAT_DERPMAP_URL) {
          return new Response(JSON.stringify(mockMap), { status: 200 });
        }
        if (url.includes("derp301.example.com")) {
          await new Promise((r) => setTimeout(r, 60));
          return new Response(null, { status: 204 });
        }
        if (url.includes("derp302.example.com")) {
          return new Response(null, { status: 204 });
        }
        return new Response(null, { status: 500 });
      }) as unknown as typeof fetch;

      const resolvedUrl = await resolveWasmDerpMapUrl(null, undefined, fakeFetch);
      expect(resolvedUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/derpmap\.json$/);

      const served = (await (await fetch(resolvedUrl)).json()) as {
        Regions: Record<string, { RegionID: number; RegionCode: string }>;
      };
      expect(Object.keys(served.Regions)).toEqual(["302"]);
      expect(served.Regions["302"].RegionCode).toBe("fra");
    });

    it("falls back to DEFAULT_TAILCAT_DERPMAP_URL when fetch fails", async () => {
      const fakeFetch = vi.fn(async () => {
        throw new Error("network down");
      }) as unknown as typeof fetch;

      const resolvedUrl = await resolveWasmDerpMapUrl(null, undefined, fakeFetch);
      expect(resolvedUrl).toBe(DEFAULT_TAILCAT_DERPMAP_URL);
    });
  });

  describe("isAsarPath", () => {
    it("detects ASAR archive paths across platforms", () => {
      expect(
        isAsarPath("/opt/ytmd/resources/app.asar/.vite/main/tailcat-wasm-worker.cjs"),
      ).toBe(true);
      expect(
        isAsarPath(
          "C:\\Program Files\\YTMDesktop\\resources\\app.asar\\.vite\\main\\tailcat-wasm-worker.cjs",
        ),
      ).toBe(true);
      expect(
        isAsarPath("/Applications/YTMDesktop.app/Contents/Resources/app.asar"),
      ).toBe(true);
      expect(isAsarPath("/workspace/ytmd/.vite/main/tailcat-wasm-worker.cjs")).toBe(
        false,
      );
      expect(
        isAsarPath("/opt/ytmd/resources/app.asar.unpacked/tailcat-wasm-worker.cjs"),
      ).toBe(false);
    });
  });

  describe("TailcatWasmWorkerClient log forwarding", () => {
    it("forwards worker log messages to logger with sensitive tokens redacted", async () => {
      const fakeWorker = new EventEmitter() as Worker &
        EventEmitter & {
          postMessage: ReturnType<typeof vi.fn>;
          terminate: ReturnType<typeof vi.fn>;
        };
      fakeWorker.postMessage = vi.fn();
      fakeWorker.terminate = vi.fn().mockResolvedValue(0);

      const logger = {
        debug: vi.fn(),
        info: vi.fn(),
        warn: vi.fn(),
        error: vi.fn(),
      };

      const client = new TailcatWasmWorkerClient(
        { wasmPath: "/a/tailcat.wasm.gz", wasmExecPath: "/a/wasm_exec.js" },
        "/a/tailcat-wasm-worker.cjs",
        () => fakeWorker,
        logger,
      );

      fakeWorker.emit("message", {
        type: "log",
        level: "warn",
        message: "Tailcat WASM dial failed for tcSecretAddr1234567890",
        error: "invite ytmd://l/SECRET_INVITE_PAYLOAD region 301 missing",
      });

      expect(logger.warn).toHaveBeenCalledWith(
        "Tailcat WASM dial failed for tc[REDACTED]",
        { error: "invite ytmd://l/[redacted] region 301 missing" },
      );

      await client.terminate();
    });
  });
});
