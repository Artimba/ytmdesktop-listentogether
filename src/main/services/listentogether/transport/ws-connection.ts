import WebSocket, { type RawData } from "ws";
import type { TransportConnection, TransportMode } from "./types";

/** Normalizes a `ws` `RawData` frame payload into a Node `Buffer`. */
export function rawDataToBuffer(data: RawData): Buffer {
  if (Buffer.isBuffer(data)) return data;
  if (Array.isArray(data)) return Buffer.concat(data);
  if (data instanceof ArrayBuffer) return Buffer.from(data);
  return Buffer.from(data as Uint8Array);
}

/** Wraps an open `ws` WebSocket in a `TransportConnection` adapter. */
export function createTransportConnection(
  ws: WebSocket,
  options: {
    id: string;
    mode: TransportMode;
    remoteLabel: string;
    peerAddress?: string;
    onClose?: () => void;
  },
): { conn: TransportConnection; emitError: (error: Error) => void } {
  const messageHandlers = new Set<(data: Buffer) => void>();
  const closeHandlers = new Set<(code: number, reason: string) => void>();
  const errorHandlers = new Set<(error: Error) => void>();
  let onCloseCalled = false;
  let closeFallbackTimer: NodeJS.Timeout | null = null;

  const invokeOnClose = () => {
    if (onCloseCalled) return;
    onCloseCalled = true;
    options.onClose?.();
  };

  const emitError = (err: Error) => {
    for (const handler of errorHandlers) {
      handler(err);
    }
  };

  ws.on("message", (data: RawData) => {
    const buf = rawDataToBuffer(data);
    for (const handler of messageHandlers) {
      handler(buf);
    }
  });

  ws.on("close", (code: number, reason: Buffer) => {
    if (closeFallbackTimer) {
      clearTimeout(closeFallbackTimer);
      closeFallbackTimer = null;
    }
    invokeOnClose();
    const reasonStr = reason.toString("utf8");
    for (const handler of closeHandlers) {
      handler(code, reasonStr);
    }
  });

  ws.on("error", emitError);

  const conn: TransportConnection = {
    id: options.id,
    mode: options.mode,
    remoteLabel: options.remoteLabel,
    ...(options.peerAddress !== undefined
      ? { peerAddress: options.peerAddress }
      : {}),
    get isOpen() {
      return ws.readyState === WebSocket.OPEN;
    },
    send(data: Uint8Array | Buffer) {
      if (ws.readyState !== WebSocket.OPEN) {
        return;
      }
      ws.send(data);
    },
    close(code?: number, reason?: string) {
      if (ws.readyState === WebSocket.CLOSED) {
        invokeOnClose();
        return;
      }
      if (ws.readyState === WebSocket.CONNECTING) {
        ws.terminate();
        invokeOnClose();
        return;
      }
      if (ws.readyState === WebSocket.OPEN) {
        ws.close(code, reason);
      }
      if (!closeFallbackTimer) {
        closeFallbackTimer = setTimeout(() => {
          closeFallbackTimer = null;
          if (ws.readyState !== WebSocket.CLOSED) {
            try {
              ws.terminate();
            } catch {
              // ignore
            }
          }
          invokeOnClose();
        }, 1_500);
        closeFallbackTimer.unref?.();
      }
    },
    onMessage(handler) {
      messageHandlers.add(handler);
      return () => messageHandlers.delete(handler);
    },
    onClose(handler) {
      closeHandlers.add(handler);
      return () => closeHandlers.delete(handler);
    },
    onError(handler) {
      errorHandlers.add(handler);
      return () => errorHandlers.delete(handler);
    },
  };

  return { conn, emitError };
}
