import type { MessagePort } from "node:worker_threads";
import type { CertificateErrorReason } from "./certificate-error.js";
import type { NetworkPeer } from "./private-network.js";

export interface WireCapabilities {
  readonly curl: boolean;
  readonly http3: boolean;
  readonly proxy: boolean;
}

export interface WireRequest {
  readonly type: "request";
  readonly scope: number;
  readonly timeout: number;
  readonly push: boolean;
  readonly protocol: "http1" | "http2" | "curl";
  readonly http3Port?: number;
  readonly userAgent?: string;
  readonly url: string;
  readonly method: string;
  readonly headers: Record<string, string>;
  readonly body: Uint8Array | undefined;
  readonly peer: NetworkPeer;
  readonly usePush: boolean;
  readonly earlyHints: boolean;
  readonly port: MessagePort;
}

export type WireCommand = WireRequest |
  { readonly type: "websocket"; readonly url: string; readonly space: NetworkPeer["addressSpace"]; readonly port: MessagePort } |
  { readonly type: "resolve"; readonly url: string; readonly port: MessagePort } |
  { readonly type: "release"; readonly scope: number } |
  { readonly type: "attach"; readonly port: MessagePort };

export interface WireHeadData {
  readonly status: number;
  readonly url: string;
  readonly headers: Record<string, string>;
  readonly setCookies: readonly string[];
  readonly nextHopProtocol?: string;
  readonly fromPush?: true;
  readonly receivedAt: number;
  readonly threadId: number;
}

export type WireMessage =
  | { readonly type: "head"; readonly head: WireHeadData }
  | { readonly type: "hints"; readonly headers: Readonly<Record<string, string>> }
  | { readonly type: "unavailable"; readonly remember: boolean }
  | ArrayBuffer
  | { readonly type: "done" }
  | { readonly type: "error"; readonly message: string; readonly certificate?: CertificateErrorReason };
