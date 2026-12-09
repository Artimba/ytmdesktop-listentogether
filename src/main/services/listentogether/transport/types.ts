export type TransportMode = "direct" | "tailcat" | "relay";

export type DiscoveredLanRoom = {
  lookupId: string;
  host: string;
  port: number;
  label: string;
  endpoint: string;
  lastSeenMs: number;
};

export interface TransportConnection {
  readonly id: string;
  readonly mode: TransportMode;
  readonly remoteLabel: string;
  readonly peerAddress?: string;
  readonly isOpen: boolean;
  send(data: Uint8Array | Buffer): void;
  close(code?: number, reason?: string): void;
  onMessage(handler: (data: Buffer) => void): () => void;
  onClose(handler: (code: number, reason: string) => void): () => void;
  onError(handler: (error: Error) => void): () => void;
}

export interface ITransport {
  readonly mode: TransportMode;
  connect(signal?: AbortSignal): Promise<TransportConnection>;
  close(): void;
}
