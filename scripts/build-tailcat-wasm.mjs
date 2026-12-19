import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";

const ROOT_DIR = process.cwd();
const WASM_SRC_DIR = path.join(ROOT_DIR, "tailcat-wasm");
const OUT_DIR = path.join(ROOT_DIR, "resources", "bin");

function sha256(buf) {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

function findWasmExecJs(goroot) {
  const candidates = [
    path.join(goroot, "lib", "wasm", "wasm_exec.js"),
    path.join(goroot, "misc", "wasm", "wasm_exec.js"),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  throw new Error(
    `Could not find wasm_exec.js in GOROOT (${goroot}). Checked: ${candidates.join(", ")}`,
  );
}

function main() {
  const goVersion = execFileSync("go", ["version"], { encoding: "utf8" }).trim();
  const goroot = execFileSync("go", ["env", "GOROOT"], {
    encoding: "utf8",
  }).trim();
  const buildTagsPath = path.join(WASM_SRC_DIR, "build-tags.txt");
  const buildTags = fs.readFileSync(buildTagsPath, "utf8").trim();

  console.log(`[build-tailcat-wasm] Using ${goVersion} (GOROOT=${goroot})`);

  if (!fs.existsSync(path.join(WASM_SRC_DIR, "go.sum"))) {
    console.log("[build-tailcat-wasm] Running go mod tidy...");
    execFileSync("go", ["mod", "tidy"], {
      cwd: WASM_SRC_DIR,
      stdio: "inherit",
      env: { ...process.env, GOOS: "js", GOARCH: "wasm" },
    });
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tailcat-wasm-build-"));
  const rawWasmPath = path.join(tmpDir, "tailcat.wasm");

  try {
    console.log("[build-tailcat-wasm] Compiling tailcat.wasm (GOOS=js GOARCH=wasm)...");
    execFileSync(
      "go",
      ["build", "-trimpath", "-tags", buildTags, "-ldflags", "-s -w", "-o", rawWasmPath, "."],
      {
        cwd: WASM_SRC_DIR,
        stdio: "inherit",
        env: {
          ...process.env,
          GOOS: "js",
          GOARCH: "wasm",
          CGO_ENABLED: "0",
        },
      },
    );

    const rawWasm = fs.readFileSync(rawWasmPath);
    const gzWasm = zlib.gzipSync(rawWasm, { level: 9 });
    const wasmExecSrc = findWasmExecJs(goroot);
    const wasmExecBuf = fs.readFileSync(wasmExecSrc);

    fs.mkdirSync(OUT_DIR, { recursive: true });
    const outWasmGz = path.join(OUT_DIR, "tailcat.wasm.gz");
    const outWasmExec = path.join(OUT_DIR, "wasm_exec.js");
    const outManifest = path.join(OUT_DIR, "tailcat-wasm.json");

    fs.writeFileSync(outWasmGz, gzWasm);
    fs.writeFileSync(outWasmExec, wasmExecBuf);

    const manifest = {
      goVersion,
      rawBytes: rawWasm.length,
      gzipBytes: gzWasm.length,
      rawSha256: sha256(rawWasm),
      gzipSha256: sha256(gzWasm),
      wasmExecSha256: sha256(wasmExecBuf),
    };
    fs.writeFileSync(outManifest, `${JSON.stringify(manifest, null, 2)}\n`);

    console.log(
      `[build-tailcat-wasm] Done: raw=${(rawWasm.length / 1024 / 1024).toFixed(2)} MiB, gzip=${(gzWasm.length / 1024 / 1024).toFixed(2)} MiB -> ${outWasmGz}`,
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

main();
