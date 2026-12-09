import { ipcMain, safeStorage } from "electron";
import log from "electron-log";
import type { MemoryStoreSchema } from "~shared/store/schema";
import type MemoryStore from "../services/memorystore";
import type AppWindowManager from "../services/windowmanager";
import type YTMViewManager from "../services/ytmviewmanager";

/**
 * Checks safeStorage availability and registers sender-verified
 * `safeStorage:decryptString` and `safeStorage:encryptString` IPC handlers.
 */
export async function setupSafeStorageIpc(deps: {
  memoryStore: MemoryStore<MemoryStoreSchema>;
  windowManager: AppWindowManager;
  ytmViewManager: YTMViewManager;
}): Promise<void> {
  const { memoryStore, windowManager, ytmViewManager } = deps;

  if (!(await safeStorage.isAsyncEncryptionAvailable())) {
    memoryStore.set("safeStorageAvailable", false);
  } else {
    memoryStore.set("safeStorageAvailable", true);
  }

  function assertAuthorizedSafeStorageSender(
    senderId: number,
    channel: string,
  ): void {
    const ytmViewWebContentsId = ytmViewManager.getView()?.webContents?.id;
    if (
      ytmViewWebContentsId !== undefined &&
      senderId === ytmViewWebContentsId
    ) {
      log.warn(
        `safeStorage: rejected ${channel} from unauthorized sender ${senderId} (ytmView webContents)`,
      );
      throw new Error("Unauthorized sender for safeStorage");
    }

    const settingsWebContentsId = windowManager.hasWindow("Settings")
      ? windowManager.getWindow("Settings").webContents?.id
      : undefined;
    if (
      settingsWebContentsId === undefined ||
      senderId !== settingsWebContentsId
    ) {
      log.warn(
        `safeStorage: rejected ${channel} from unauthorized sender ${senderId} (expected Settings webContents ${settingsWebContentsId ?? "none"})`,
      );
      throw new Error("Unauthorized sender for safeStorage");
    }
  }

  ipcMain.handle("safeStorage:decryptString", async (event, value: string) => {
    assertAuthorizedSafeStorageSender(
      event.sender.id,
      "safeStorage:decryptString",
    );
    if (!memoryStore.get("safeStorageAvailable")) {
      throw new Error("safeStorage is unavailable");
    }

    if (value) {
      const decrypt = await safeStorage.decryptStringAsync(
        Buffer.from(value, "hex"),
      );
      return decrypt.result;
    }
    return null;
  });

  ipcMain.handle("safeStorage:encryptString", async (event, value: string) => {
    assertAuthorizedSafeStorageSender(
      event.sender.id,
      "safeStorage:encryptString",
    );
    if (!memoryStore.get("safeStorageAvailable")) {
      throw new Error("safeStorage is unavailable");
    }

    const encrypt = await safeStorage.encryptStringAsync(value);
    return encrypt.toString("hex");
  });
}
