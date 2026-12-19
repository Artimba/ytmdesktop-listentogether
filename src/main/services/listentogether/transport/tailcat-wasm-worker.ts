import fs from "node:fs";
import net from "node:net";
import vm from "node:vm";
import { parentPort, workerData } from "node:worker_threads";
import zlib from "node:zlib";

type WasmConn = {
  port: number;
  read: () => Promise<Uint8Array | null>;
  write: (data: Uint8Array) => Promise<void>;
  closeWrite?: () => Promise<void>;
  close: () => void;
};

type WasmListener = {
  addr: string;
  privateKeyJSON: string;
  close: () => void;
};

type WasmGlobals = {
  Go?: new () => {
    importObject: WebAssembly.Imports;
    run: (instance: WebAssembly.Instance) => Promise<void>;
  };
  onTailcatReady?: () => void;
  tailcatListen?: (opts: {
    derpMapURL: string;
    privateKey?: string;
    timeoutMs?: number;
    verbose?: boolean;
    onConnection: (conn: WasmConn) => void;
  }) => Promise<WasmListener>;
  tailcatDial?: (opts: {
    addr: string;
    derpMapURL?: string;
    privateKey?: string;
    port?: number;
    timeoutMs?: number;
    verbose?: boolean;
  }) => Promise<WasmConn>;
};

type WorkerInitData = {
  wasmPath: string;
  wasmExecPath: string;
};

type WorkerRequest =
  | {
      id: number;
      type: "listen";
      derpMapUrl: string;
      localPort: number;
      privateKey?: string;
      timeoutMs?: number;
      verbose?: boolean;
    }
  | {
      id: number;
      type: "stopListen";
    }
  | {
      id: number;
      type: "startForward";
      tcAddress: string;
      remotePort: number;
      derpMapUrl: string;
      timeoutMs?: number;
      verbose?: boolean;
    }
  | {
      id: number;
      type: "stopForward";
      forwardId: number;
    }
  | {
      id: number;
      type: "probe";
      tcAddress: string;
      remotePort: number;
      derpMapUrl: string;
      timeoutMs?: number;
      verbose?: boolean;
    }
  | {
      id: number;
      type: "shutdown";
    };

type ActiveForward = {
  server: net.Server;
  closers: Set<() => void>;
};

const MAX_PROBE_RESPONSE_BYTES = 16_384;

if (!parentPort) {
  throw new Error("tailcat-wasm-worker must be run inside a Worker thread");
}
const port = parentPort;

const initData = workerData as WorkerInitData;
const globals = globalThis as unknown as WasmGlobals;

let readyPromise: Promise<void> | null = null;
let activeListener: WasmListener | null = null;
const listenerClosers = new Set<() => void>();
let nextForwardId = 1;
const activeForwards = new Map<number, ActiveForward>();

function ensureWasmReady(): Promise<void> {
  if (readyPromise) {
    return readyPromise;
  }
  readyPromise = (async () => {
    const wasmExecSource = fs.readFileSync(initData.wasmExecPath, "utf8");
    vm.runInThisContext(wasmExecSource, { filename: initData.wasmExecPath });

    const GoCtor = globals.Go;
    if (typeof GoCtor !== "function") {
      throw new Error("wasm_exec.js did not define global Go constructor");
    }

    const rawOrGz = fs.readFileSync(initData.wasmPath);
    const wasmBytes = initData.wasmPath.endsWith(".gz")
      ? zlib.gunzipSync(rawOrGz)
      : rawOrGz;

    const go = new GoCtor();
    const readySignal = new Promise<void>((resolve) => {
      globals.onTailcatReady = () => {
        globals.onTailcatReady = undefined;
        resolve();
      };
    });

    const instantiated = await WebAssembly.instantiate(
      wasmBytes,
      go.importObject,
    );
    const runPromise = go.run(instantiated.instance);
    runPromise.catch((err) => {
      port.postMessage({
        type: "fatal",
        error: err instanceof Error ? err.message : String(err),
      });
    });

    await readySignal;
  })();
  return readyPromise;
}

function bridgeTcpAndWasmConn(
  socket: net.Socket,
  wasmConn: WasmConn,
  registry: Set<() => void>,
): void {
  let closed = false;
  const closeBoth = () => {
    if (closed) return;
    closed = true;
    registry.delete(closeBoth);
    try {
      wasmConn.close();
    } catch {
      // ignore
    }
    try {
      if (!socket.destroyed) {
        socket.destroy();
      }
    } catch {
      // ignore
    }
  };
  registry.add(closeBoth);

  socket.on("error", closeBoth);
  socket.on("close", closeBoth);

  // TCP -> WASM (serialized writes with backpressure)
  let writeChain: Promise<void> = Promise.resolve();
  socket.on("data", (chunk: Buffer) => {
    if (closed) return;
    socket.pause();
    const bytes = new Uint8Array(
      chunk.buffer,
      chunk.byteOffset,
      chunk.byteLength,
    );
    writeChain = writeChain
      .then(() => {
        if (closed) return;
        return wasmConn.write(bytes);
      })
      .then(() => {
        if (!closed && !socket.destroyed) {
          socket.resume();
        }
      })
      .catch(() => {
        closeBoth();
      });
  });

  socket.on("end", () => {
    writeChain = writeChain
      .then(() => {
        if (!closed && typeof wasmConn.closeWrite === "function") {
          return wasmConn.closeWrite();
        }
        return undefined;
      })
      .catch(() => {
        closeBoth();
      });
  });

  // WASM -> TCP (pull-based read loop with drain backpressure)
  void (async () => {
    try {
      while (!closed && !socket.destroyed) {
        const chunk = await wasmConn.read();
        if (closed || chunk === null) {
          break;
        }
        if (chunk.byteLength === 0) continue;
        const ok = socket.write(
          Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength),
        );
        if (!ok && !closed && !socket.destroyed) {
          await new Promise<void>((resolve) => {
            const onDone = () => {
              socket.off("drain", onDone);
              socket.off("close", onDone);
              socket.off("error", onDone);
              resolve();
            };
            socket.once("drain", onDone);
            socket.once("close", onDone);
            socket.once("error", onDone);
          });
        }
      }
      if (!closed && !socket.destroyed) {
        socket.end();
      }
    } catch {
      // fall through to closeBoth
    } finally {
      closeBoth();
    }
  })();
}

function stopActiveListener(): void {
  for (const closeFn of Array.from(listenerClosers)) {
    closeFn();
  }
  listenerClosers.clear();
  if (activeListener) {
    try {
      activeListener.close();
    } catch {
      // ignore
    }
    activeListener = null;
  }
}

function stopForwardById(forwardId: number): void {
  const entry = activeForwards.get(forwardId);
  if (!entry) return;
  activeForwards.delete(forwardId);
  for (const closeFn of Array.from(entry.closers)) {
    closeFn();
  }
  entry.closers.clear();
  try {
    entry.server.close();
  } catch {
    // ignore
  }
}

function parseRawHttpResponse(raw: string): {
  statusCode: number;
  body: string;
} {
  const headerEnd = raw.indexOf("\r\n\r\n");
  if (headerEnd === -1) {
    return { statusCode: 0, body: "" };
  }
  const headerBlock = raw.slice(0, headerEnd);
  const statusLine = headerBlock.split("\r\n")[0] ?? "";
  const match = statusLine.match(/^HTTP\/\d+\.\d+\s+(\d{3})/);
  const statusCode = match ? Number(match[1]) : 0;
  let body = raw.slice(headerEnd + 4);

  if (/^transfer-encoding:\s*chunked\b/im.test(headerBlock)) {
    const decoded: string[] = [];
    let offset = 0;
    while (offset < body.length) {
      const sizeEnd = body.indexOf("\r\n", offset);
      if (sizeEnd === -1) break;
      const chunkSize = Number.parseInt(
        body.slice(offset, sizeEnd).split(";")[0].trim(),
        16,
      );
      if (!Number.isFinite(chunkSize) || chunkSize <= 0) break;
      const dataStart = sizeEnd + 2;
      decoded.push(body.slice(dataStart, dataStart + chunkSize));
      offset = dataStart + chunkSize + 2;
    }
    body = decoded.join("");
  }

  return { statusCode, body };
}

async function handleRequest(req: WorkerRequest): Promise<unknown> {
  if (req.type === "shutdown") {
    stopActiveListener();
    for (const id of Array.from(activeForwards.keys())) {
      stopForwardById(id);
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 250));
    return { ok: true };
  }

  if (req.type === "stopListen") {
    stopActiveListener();
    return { ok: true };
  }

  if (req.type === "stopForward") {
    stopForwardById(req.forwardId);
    return { ok: true };
  }

  await ensureWasmReady();

  if (req.type === "listen") {
    stopActiveListener();
    if (typeof globals.tailcatListen !== "function") {
      throw new Error("tailcatListen is not exported by WASM module");
    }
    const listener = await globals.tailcatListen({
      derpMapURL: req.derpMapUrl,
      privateKey: req.privateKey,
      timeoutMs: req.timeoutMs,
      verbose: req.verbose,
      onConnection: (wasmConn: WasmConn) => {
        const socket = net.connect({
          host: "127.0.0.1",
          port: req.localPort,
        });
        socket.setNoDelay(true);
        bridgeTcpAndWasmConn(socket, wasmConn, listenerClosers);
      },
    });
    activeListener = listener;
    return {
      addr: listener.addr,
      privateKeyJSON: listener.privateKeyJSON,
    };
  }

  if (req.type === "startForward") {
    if (typeof globals.tailcatDial !== "function") {
      throw new Error("tailcatDial is not exported by WASM module");
    }
    const forwardId = nextForwardId++;
    const closers = new Set<() => void>();
    const server = net.createServer((socket) => {
      socket.setNoDelay(true);
      if (!activeForwards.has(forwardId)) {
        socket.destroy();
        return;
      }
      socket.pause();
      void globals
        .tailcatDial!({
          addr: req.tcAddress,
          port: req.remotePort,
          derpMapURL: req.derpMapUrl,
          timeoutMs: req.timeoutMs,
          verbose: req.verbose,
        })
        .then((wasmConn) => {
          if (!activeForwards.has(forwardId) || socket.destroyed) {
            try {
              wasmConn.close();
            } catch {
              // ignore
            }
            socket.destroy();
            return;
          }
          bridgeTcpAndWasmConn(socket, wasmConn, closers);
          socket.resume();
        })
        .catch((err) => {
          port.postMessage({
            type: "log",
            level: "warn",
            message: "Tailcat WASM dial failed",
            error: err instanceof Error ? err.message : String(err),
          });
          if (!socket.destroyed) {
            socket.destroy();
          }
        });
    });

    const localPort = await new Promise<number>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        server.off("error", reject);
        const addr = server.address();
        if (typeof addr === "object" && addr && addr.port > 0) {
          resolve(addr.port);
        } else {
          reject(new Error("Failed to bind local forwarder port"));
        }
      });
    });

    activeForwards.set(forwardId, { server, closers });
    return { forwardId, localPort };
  }

  if (req.type === "probe") {
    if (typeof globals.tailcatDial !== "function") {
      throw new Error("tailcatDial is not exported by WASM module");
    }
    const timeoutMs = req.timeoutMs ?? 4_500;
    const deadline = Date.now() + timeoutMs;
    const wasmConn = await globals.tailcatDial({
      addr: req.tcAddress,
      port: req.remotePort,
      derpMapURL: req.derpMapUrl,
      timeoutMs,
      verbose: req.verbose,
    });

    let readTimer: NodeJS.Timeout | null = null;
    try {
      const remaining = Math.max(250, deadline - Date.now());
      readTimer = setTimeout(() => {
        try {
          wasmConn.close();
        } catch {
          // ignore
        }
      }, remaining);

      const reqBytes = new TextEncoder().encode(
        "GET /lt-status HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n",
      );
      await wasmConn.write(reqBytes);

      const chunks: Buffer[] = [];
      let totalBytes = 0;
      while (totalBytes < MAX_PROBE_RESPONSE_BYTES) {
        const chunk = await wasmConn.read();
        if (chunk === null) break;
        const buf = Buffer.from(
          chunk.buffer,
          chunk.byteOffset,
          chunk.byteLength,
        );
        chunks.push(buf);
        totalBytes += buf.length;
      }
      const raw = Buffer.concat(chunks, totalBytes).toString("utf8");
      return parseRawHttpResponse(raw);
    } finally {
      if (readTimer) {
        clearTimeout(readTimer);
      }
      try {
        wasmConn.close();
      } catch {
        // ignore
      }
    }
  }

  throw new Error(`Unsupported worker request type`);
}

port.on("message", (msg: WorkerRequest) => {
  void handleRequest(msg)
    .then((result) => {
      port.postMessage({ id: msg.id, ok: true, result });
      if (msg.type === "shutdown") {
        process.exit(0);
      }
    })
    .catch((err) => {
      port.postMessage({
        id: msg.id,
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    });
});
