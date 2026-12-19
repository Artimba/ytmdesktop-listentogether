import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, test } from "@playwright/test";
import {
  closeYtmdInstance,
  enqueueTrackInRoom,
  getListenTogetherState,
  getTailcatEndpoint,
  launchYtmdInstance,
  type YtmdE2EInstance,
} from "./helpers/electron-app";

const REPO_ROOT = path.resolve(__dirname, "../..");
const NATIVE_TAILCAT_BIN = path.join(
  REPO_ROOT,
  "resources",
  "bin",
  process.platform === "win32" ? "tailcat.exe" : "tailcat",
);
const WASM_ASSET_GZ = path.join(
  REPO_ROOT,
  "resources",
  "bin",
  "tailcat.wasm.gz",
);
const WASM_EXEC_JS = path.join(REPO_ROOT, "resources", "bin", "wasm_exec.js");
const WASM_WORKER_CJS = path.join(
  REPO_ROOT,
  ".vite",
  "main",
  "tailcat-wasm-worker.cjs",
);

const HAS_WASM =
  fs.existsSync(WASM_ASSET_GZ) &&
  fs.existsSync(WASM_EXEC_JS) &&
  fs.existsSync(WASM_WORKER_CJS);
const HAS_NATIVE = fs.existsSync(NATIVE_TAILCAT_BIN);

type PersistedTailcatKey = {
  Private: string;
  Public: {
    ServerPublic: string;
    ServerDiscoPublic: string;
    PresharedKey: string;
    RegionID: number;
  };
};

function parseTcAddressWithCli(tcAddress: string): {
  ServerPublic: string;
  RegionID: number;
} {
  const out = execFileSync(NATIVE_TAILCAT_BIN, ["parse", tcAddress], {
    encoding: "utf8",
  });
  return JSON.parse(out) as { ServerPublic: string; RegionID: number };
}

function generateNativeUnpinnedKeyJson(): PersistedTailcatKey {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ytmd-tc-genkey-"));
  const keyFile = path.join(tmpDir, "host.private.json");
  try {
    execFileSync(NATIVE_TAILCAT_BIN, ["genkey", `--key=${keyFile}`], {
      encoding: "utf8",
    });
    const parsed = JSON.parse(
      fs.readFileSync(keyFile, "utf8"),
    ) as PersistedTailcatKey;
    expect(parsed.Public.RegionID).toBe(-1);
    return parsed;
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

function readHostPrivateKey(userDataDir: string): PersistedTailcatKey {
  const keyPath = path.join(
    userDataDir,
    "listentogether-tailcat-state",
    "host.private.json",
  );
  return JSON.parse(fs.readFileSync(keyPath, "utf8")) as PersistedTailcatKey;
}

function writeHostPrivateKey(
  userDataDir: string,
  key: PersistedTailcatKey,
): void {
  const stateDir = path.join(userDataDir, "listentogether-tailcat-state");
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const keyPath = path.join(stateDir, "host.private.json");
  fs.writeFileSync(keyPath, `${JSON.stringify(key, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
  try {
    fs.chmodSync(keyPath, 0o600);
  } catch {
    // Ignore chmod failures on non-POSIX filesystems
  }
}

function encodeSyntheticTcAddress(regionId: number): string {
  const cbor = Buffer.concat([
    Buffer.from([0xa4]), // map(4)
    Buffer.from([0x61, 0x70]), // "p"
    Buffer.from([0x58, 0x20]), // bytes(32)
    Buffer.alloc(32, 0x11),
    Buffer.from([0x61, 0x6b]), // "k"
    Buffer.from([0x58, 0x20]), // bytes(32)
    Buffer.alloc(32, 0x22),
    Buffer.from([0x61, 0x71]), // "q"
    Buffer.from([0x58, 0x20]), // bytes(32)
    Buffer.alloc(32, 0x33),
    Buffer.from([0x61, 0x69]), // "i"
    Buffer.from([0x19, (regionId >> 8) & 0xff, regionId & 0xff]), // uint16
  ]);
  return `tc${cbor.toString("base64url")}`;
}

async function createRoomFromLobby(
  instance: YtmdE2EInstance,
  displayName: string,
): Promise<string> {
  await instance.listenTogetherPage.locator("#lt-display-name").fill(displayName);
  await instance.listenTogetherPage
    .getByRole("button", { name: "Create Room" })
    .click();
  await expect(
    instance.listenTogetherPage.getByTestId("lt-invite-btn"),
  ).toBeVisible({ timeout: 25_000 });
  const state = await getListenTogetherState(instance);
  const inviteUrl = state.room?.inviteUrl ?? "";
  expect(inviteUrl).toMatch(/^ytmd:\/\/l\//);
  return inviteUrl;
}

async function joinRoomByInviteUrl(
  guest: YtmdE2EInstance,
  inviteUrl: string,
  displayName: string,
): Promise<void> {
  const joinRes = await guest.electronApp.evaluate(
    (_electron, args: { url: string; name: string }) => {
      const ctx = (globalThis as any).__ytmdE2E;
      return ctx.listenTogetherService.joinByUrl(args.url, {
        displayName: args.name,
      });
    },
    { url: inviteUrl, name: displayName },
  );
  expect(joinRes).toEqual({ ok: true });
  await expect(
    guest.listenTogetherPage.getByTestId("lt-leave-btn"),
  ).toBeVisible({ timeout: 20_000 });
}

async function completeMutualFriendHandshake(
  host: YtmdE2EInstance,
  guest: YtmdE2EInstance,
): Promise<void> {
  const hostState = await getListenTogetherState(host);
  const guestPeerId = hostState.room?.members.find(
    (m: { role: string }) => m.role !== "admin",
  )?.peerId;
  expect(guestPeerId).toBeTruthy();

  const reqRes = await host.electronApp.evaluate(
    (_electron, targetPeerId: string) => {
      const ctx = (globalThis as any).__ytmdE2E;
      return ctx.listenTogetherService.handleCommand({
        type: "sendFriendRequest",
        targetPeerId,
      });
    },
    guestPeerId,
  );
  expect(reqRes).toEqual({ ok: true });

  await expect
    .poll(async () => {
      const st = await getListenTogetherState(guest);
      return st.pendingFriendRequests?.length ?? 0;
    })
    .toBeGreaterThan(0);

  const guestState = await getListenTogetherState(guest);
  const reqId = guestState.pendingFriendRequests[0].id;
  const acceptRes = await guest.electronApp.evaluate(
    (_electron, id: string) => {
      const ctx = (globalThis as any).__ytmdE2E;
      return ctx.listenTogetherService.handleCommand({
        type: "respondFriendRequest",
        requestId: id,
        accept: true,
      });
    },
    reqId,
  );
  expect(acceptRes).toEqual({ ok: true });

  await expect
    .poll(async () => {
      const [h, g] = await Promise.all([
        getListenTogetherState(host),
        getListenTogetherState(guest),
      ]);
      return Boolean(
        h.friends?.length > 0 &&
          h.friends[0]?.tcAddress &&
          g.friends?.length > 0 &&
          g.friends[0]?.tcAddress,
      );
    })
    .toBe(true);
}

test.describe("Tailcat Networking E2E", () => {
  const instances: YtmdE2EInstance[] = [];
  const tempDirs: string[] = [];

  test.skip(
    !HAS_WASM || !HAS_NATIVE,
    "Requires built resources/bin/tailcat.wasm.gz, .vite/main/tailcat-wasm-worker.cjs, and native tailcat CLI",
  );

  test.afterEach(async () => {
    const toClose = instances.splice(0, instances.length);
    await Promise.all(toClose.map((inst) => closeYtmdInstance(inst)));
    const dirs = tempDirs.splice(0, tempDirs.length);
    for (const dir of dirs) {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        // Ignore cleanup errors
      }
    }
  });

  test("WASM host pins RegionID, guest joins over Tailcat WASM, and queue syncs", async () => {
    const host = await launchYtmdInstance({
      env: { YTMD_TAILCAT_BIN: undefined },
    });
    const guest = await launchYtmdInstance({
      env: { YTMD_TAILCAT_BIN: undefined },
    });
    instances.push(host, guest);

    const inviteUrl = await createRoomFromLobby(host, "WasmHost");

    const hostKey = readHostPrivateKey(host.userDataDir);
    expect(hostKey.Public.RegionID).toBeGreaterThan(0);

    const tcEndpoint = await getTailcatEndpoint(host);
    expect(tcEndpoint.port).toBe(47820);
    expect(tcEndpoint.address).toMatch(/^tc/);
    expect(parseTcAddressWithCli(tcEndpoint.address!).RegionID).toBe(
      hostKey.Public.RegionID,
    );

    await joinRoomByInviteUrl(guest, inviteUrl, "WasmGuest");

    const guestState = await getListenTogetherState(guest);
    expect(guestState.room?.connectionKind).toBe("tailcat");
    expect(guestState.room?.members).toHaveLength(2);

    await enqueueTrackInRoom(host, {
      entryId: "tc-wasm-sync-1",
      videoId: "dQw4w9WgXcQ",
      title: "Tailcat WASM Synced Track",
      author: "Test Artist",
      durationSec: 213,
      thumbnailUrl: null,
    });

    await expect(guest.listenTogetherPage.locator("body")).toContainText(
      "Tailcat WASM Synced Track",
      { timeout: 15_000 },
    );
  });

  test("host restart preserves pinned RegionID and Friend Join reconnects over Tailcat WASM", async () => {
    test.setTimeout(90_000);
    const hostUserDataDir = fs.mkdtempSync(
      path.join(os.tmpdir(), "ytmd-e2e-tc-host-"),
    );
    tempDirs.push(hostUserDataDir);

    const host1 = await launchYtmdInstance({
      userDataDir: hostUserDataDir,
      env: { YTMD_TAILCAT_BIN: undefined },
    });
    const guest = await launchYtmdInstance({
      env: { YTMD_TAILCAT_BIN: undefined },
    });
    instances.push(host1, guest);

    const inviteUrl = await createRoomFromLobby(host1, "PersistHost");
    const host1Key = readHostPrivateKey(host1.userDataDir);
    const host1Tc = await getTailcatEndpoint(host1);
    expect(host1Key.Public.RegionID).toBeGreaterThan(0);
    expect(host1Tc.address).toMatch(/^tc/);

    await joinRoomByInviteUrl(guest, inviteUrl, "PersistGuest");
    await completeMutualFriendHandshake(host1, guest);

    // Guest returns to lobby and confirms WASM probe sees host1 as Open
    await guest.listenTogetherPage.getByTestId("lt-leave-btn").click();
    const friendsCard = guest.listenTogetherPage.getByTestId("lt-friends-card");
    await expect(friendsCard).toBeVisible();
    await expect(friendsCard.locator(".lt-status-chip")).toContainText("Open", {
      timeout: 20_000,
    });

    // Simulate host machine restart while preserving userDataDir
    const host1Idx = instances.indexOf(host1);
    if (host1Idx !== -1) instances.splice(host1Idx, 1);
    await closeYtmdInstance(host1, { preserveUserDataDir: true });

    const host2 = await launchYtmdInstance({
      userDataDir: hostUserDataDir,
      env: { YTMD_TAILCAT_BIN: undefined },
    });
    instances.push(host2);

    await createRoomFromLobby(host2, "PersistHost");
    const host2Key = readHostPrivateKey(host2.userDataDir);
    const host2Tc = await getTailcatEndpoint(host2);
    expect(host2Key.Public.RegionID).toBe(host1Key.Public.RegionID);
    expect(host2Tc.address).toBe(host1Tc.address);

    // Guest refreshes friends and joins via pure Tailcat Friend Join (no invite URL)
    const refreshBtn = friendsCard.locator('button[title="Refresh friends"]');
    await expect(refreshBtn.locator(".lt-spin")).toHaveCount(0, {
      timeout: 15_000,
    });
    await refreshBtn.click();
    await expect(friendsCard.locator(".lt-status-chip")).toContainText("Open", {
      timeout: 20_000,
    });
    await friendsCard.getByRole("button", { name: "Join", exact: true }).click();
    await expect(
      guest.listenTogetherPage.getByTestId("lt-leave-btn"),
    ).toBeVisible({ timeout: 25_000 });

    const guestState = await getListenTogetherState(guest);
    expect(guestState.room?.connectionKind).toBe("tailcat");
  });

  test("WASM self-heals legacy RegionID: -1 and stale RegionID: 1 keys on disk", async () => {
    test.setTimeout(90_000);
    const hostUserDataDir = fs.mkdtempSync(
      path.join(os.tmpdir(), "ytmd-e2e-tc-heal-"),
    );
    tempDirs.push(hostUserDataDir);

    const legacyKey = generateNativeUnpinnedKeyJson();

    // Phase A: legacy unpinned native key (RegionID: -1)
    const host1 = await launchYtmdInstance({
      userDataDir: hostUserDataDir,
      env: { YTMD_TAILCAT_BIN: undefined },
      seedTailcatPrivateKey: legacyKey,
    });
    const guest = await launchYtmdInstance({
      env: { YTMD_TAILCAT_BIN: undefined },
    });
    instances.push(host1, guest);

    const inviteUrl1 = await createRoomFromLobby(host1, "HealHost");
    const healedKeyA = readHostPrivateKey(hostUserDataDir);
    expect(healedKeyA.Public.RegionID).toBeGreaterThan(0);
    expect(healedKeyA.Public.ServerPublic).toBe(legacyKey.Public.ServerPublic);

    const tcA = await getTailcatEndpoint(host1);
    expect(tcA.address).toMatch(/^tc/);
    expect(parseTcAddressWithCli(tcA.address!).RegionID).toBe(
      healedKeyA.Public.RegionID,
    );

    await joinRoomByInviteUrl(guest, inviteUrl1, "HealGuest");
    expect((await getListenTogetherState(guest)).room?.connectionKind).toBe(
      "tailcat",
    );

    // Phase B: stale RegionID: 1 (from old Tailscale controlplane DERP map)
    await guest.listenTogetherPage.getByTestId("lt-leave-btn").click();
    await expect(
      guest.listenTogetherPage.getByRole("button", { name: "Create Room" }),
    ).toBeVisible();

    const host1Idx = instances.indexOf(host1);
    if (host1Idx !== -1) instances.splice(host1Idx, 1);
    await closeYtmdInstance(host1, { preserveUserDataDir: true });

    const staleRegionKey: PersistedTailcatKey = {
      ...healedKeyA,
      Public: {
        ...healedKeyA.Public,
        RegionID: 1,
      },
    };
    writeHostPrivateKey(hostUserDataDir, staleRegionKey);

    const host2 = await launchYtmdInstance({
      userDataDir: hostUserDataDir,
      env: { YTMD_TAILCAT_BIN: undefined },
    });
    instances.push(host2);

    const inviteUrl2 = await createRoomFromLobby(host2, "HealHost");
    const healedKeyB = readHostPrivateKey(hostUserDataDir);
    expect(healedKeyB.Public.RegionID).toBeGreaterThan(0);
    expect(healedKeyB.Public.RegionID).not.toBe(1);
    expect(healedKeyB.Public.ServerPublic).toBe(legacyKey.Public.ServerPublic);

    await joinRoomByInviteUrl(guest, inviteUrl2, "HealGuest");
    expect((await getListenTogetherState(guest)).room?.connectionKind).toBe(
      "tailcat",
    );
  });

  test("native tailcat and WASM tailcat interoperate in both directions", async () => {
    test.setTimeout(90_000);
    const nativeApp = await launchYtmdInstance({
      env: { YTMD_TAILCAT_BIN: NATIVE_TAILCAT_BIN },
    });
    const wasmApp = await launchYtmdInstance({
      env: { YTMD_TAILCAT_BIN: undefined },
    });
    instances.push(nativeApp, wasmApp);

    // Direction 1: Native Host -> WASM Guest
    const nativeInviteUrl = await createRoomFromLobby(nativeApp, "NativePeer");
    const nativeKey = readHostPrivateKey(nativeApp.userDataDir);
    expect(nativeKey.Public.RegionID).toBeGreaterThan(0);

    await joinRoomByInviteUrl(wasmApp, nativeInviteUrl, "WasmPeer");
    expect((await getListenTogetherState(wasmApp)).room?.connectionKind).toBe(
      "tailcat",
    );

    await completeMutualFriendHandshake(nativeApp, wasmApp);

    await wasmApp.listenTogetherPage.getByTestId("lt-leave-btn").click();
    await expect
      .poll(
        async () =>
          (await getListenTogetherState(nativeApp)).room?.members.length ?? 0,
        { timeout: 10_000 },
      )
      .toBe(1);
    const wasmFriendsCard =
      wasmApp.listenTogetherPage.getByTestId("lt-friends-card");
    await expect(wasmFriendsCard.locator(".lt-status-chip")).toContainText(
      "Open",
      { timeout: 20_000 },
    );

    // Direction 2: WASM Host -> Native Guest (pure Friend Join)
    await nativeApp.listenTogetherPage.getByTestId("lt-leave-btn").click();
    await expect(
      nativeApp.listenTogetherPage.getByRole("button", { name: "Create Room" }),
    ).toBeVisible();

    await createRoomFromLobby(wasmApp, "WasmPeer");

    const nativeFriendsCard =
      nativeApp.listenTogetherPage.getByTestId("lt-friends-card");
    await expect(nativeFriendsCard).toBeVisible();
    const refreshBtn = nativeFriendsCard.locator(
      'button[title="Refresh friends"]',
    );
    await expect(refreshBtn.locator(".lt-spin")).toHaveCount(0, {
      timeout: 15_000,
    });
    await refreshBtn.click();
    await expect(nativeFriendsCard.locator(".lt-status-chip")).toContainText(
      "Open",
      { timeout: 20_000 },
    );
    await nativeFriendsCard
      .getByRole("button", { name: "Join", exact: true })
      .click();
    await expect(
      nativeApp.listenTogetherPage.getByTestId("lt-leave-btn"),
    ).toBeVisible({ timeout: 25_000 });
    expect((await getListenTogetherState(nativeApp)).room?.connectionKind).toBe(
      "tailcat",
    );
  });

  test("unreachable invalid-region Tailcat address fails cleanly without poisoning subsequent WASM joins", async () => {
    const host = await launchYtmdInstance({
      env: { YTMD_TAILCAT_BIN: undefined },
    });
    const guest = await launchYtmdInstance({
      env: { YTMD_TAILCAT_BIN: undefined },
    });
    instances.push(host, guest);

    const badTcAddress = encodeSyntheticTcAddress(9999);
    expect(parseTcAddressWithCli(badTcAddress).RegionID).toBe(9999);

    const badStart = Date.now();
    const badRes = await guest.electronApp.evaluate(
      async (_electron, tcAddr: string) => {
        const ctx = (globalThis as any).__ytmdE2E;
        const svc = ctx.listenTogetherService as any;
        svc.persistence.upsertFriend({
          pubKeyB64: "synthetic-invalid-region-peer",
          displayName: "BadRegionPeer",
          tcAddress: tcAddr,
          tcPort: 47820,
        });
        return svc.handleCommand({
          type: "joinFriend",
          pubKeyB64: "synthetic-invalid-region-peer",
        });
      },
      badTcAddress,
    );
    const badElapsedMs = Date.now() - badStart;
    expect(badRes.ok).toBe(false);
    expect(badElapsedMs).toBeLessThan(12_000);

    // Subsequent valid Tailcat WASM join must still succeed cleanly
    const inviteUrl = await createRoomFromLobby(host, "HealthyHost");
    await joinRoomByInviteUrl(guest, inviteUrl, "HealthyGuest");
    expect((await getListenTogetherState(guest)).room?.connectionKind).toBe(
      "tailcat",
    );
  });
});
