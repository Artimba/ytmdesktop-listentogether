import EventEmitter from "events";
import { Socket } from "net";

export enum OPCode {
  HANDSHAKE = 0,
  FRAME = 1,
  CLOSE = 2,
  PING = 3,
  PONG = 4
}

export default class IPCClient extends EventEmitter {
  private static readonly MAX_RX_BUFFER_BYTES = 1024 * 1024;
  private socket!: Socket;
  private rxBuffer: Buffer = Buffer.alloc(0);

  constructor() {
    super();

    this.createSocket();
  }

  private createSocket() {
    this.rxBuffer = Buffer.alloc(0);
    this.socket = new Socket();
    this.socket.on("connect", () => {
      this.emit("connect");
    });
    this.socket.on("close", (hadError: boolean) => {
      this.rxBuffer = Buffer.alloc(0);
      this.emit("close", hadError);
    });
    this.socket.on("error", error => {
      if (this.listenerCount("error") > 0) {
        this.emit("error", error);
      }
    });
    this.socket.on("data", (chunk: Buffer) => {
      if (!Buffer.isBuffer(chunk)) return;
      if (this.rxBuffer.length + chunk.length > IPCClient.MAX_RX_BUFFER_BYTES) {
        this.rxBuffer = Buffer.alloc(0);
        this.socket.destroy();
        return;
      }

      this.rxBuffer = Buffer.concat([this.rxBuffer, chunk]);

      while (this.rxBuffer.length >= 8) {
        const op = this.rxBuffer.readInt32LE(0);
        const length = this.rxBuffer.readInt32LE(4);
        if (length < 0 || length > IPCClient.MAX_RX_BUFFER_BYTES - 8) {
          this.rxBuffer = Buffer.alloc(0);
          this.socket.destroy();
          return;
        }

        const totalLength = 8 + length;
        if (this.rxBuffer.length < totalLength) {
          break;
        }

        const payloadStr = this.rxBuffer.toString("utf-8", 8, totalLength);
        this.rxBuffer = this.rxBuffer.subarray(totalLength);

        try {
          const json = JSON.parse(payloadStr);
          this.emit("data", op, json);
        } catch {
          /* invalid json provided, ignore */
        }
      }
    });
  }

  public connect(ipcPath: string) {
    if (this.socket.destroyed) {
      this.createSocket();
    }
    this.socket.connect(ipcPath);
  }

  public send(data: unknown, op = OPCode.FRAME) {
    const json = JSON.stringify(data);
    const length = Buffer.byteLength(json);
    const buffer = Buffer.alloc(8 + length);
    buffer.writeInt32LE(op, 0);
    buffer.writeInt32LE(length, 4);
    buffer.write(json, 8, length);

    if (
      !this.socket.closed &&
      !this.socket.destroyed &&
      !this.socket.writableEnded &&
      this.socket.writable
    ) {
      try {
        this.socket.write(buffer);
      } catch {
        this.socket.destroy();
      }
    } else {
      this.socket.end();
      this.createSocket();
    }
  }

  public close() {
    if (!this.socket.closed) {
      this.send({}, OPCode.CLOSE);
      this.socket.end();
    }
  }

  public destroy() {
    this.rxBuffer = Buffer.alloc(0);
    this.removeAllListeners();
    this.socket.destroy();
  }
}
