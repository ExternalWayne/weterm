export interface MobileTransfer {
  id: string;
  name: string;
  direction: "upload" | "download";
  status: "waiting" | "transferring" | "done" | "error" | "cancelled";
  written: number;
  total: number;
  speed: number;
  eta: number;
  error?: string;
  sessionId?: string;
}

export interface ConnectFormValues {
  desktopId?: string;
  name: string;
  host: string;
  port: number;
  username: string;
  authType: "password" | "key" | "agent";
  password: string;
  keyPath: string;
}

export interface MobileSessionInfo {
  id: string;
  desktopId?: string;
  disconnected?: boolean;
  name: string;
  homePath: string;
  remotePath?: string;
  connectedAt: number;
  config: {
    id: string;
    name: string;
    host: string;
    port: number;
    username: string;
    authType: "password" | "key" | "agent";
    keyPath?: string;
  };
}
