import { Socket } from "node:net";

export default class CompanionServerIpcClient {
  public socket;
  public authenticated = false;
  public version: string | null = null;

  constructor(socket: Socket) {
    this.socket = socket;
  }
}
