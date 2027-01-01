import { MessageChannel, type MessagePort } from "node:worker_threads";
import { CookieJar, createBrowserNetworkStack, type BrowserNetworkStack } from "@browser-engine/guest";
import { BrowserLocalStorage, connectStoragePort, storagePortLinks } from "./local-storage.js";
import { SessionStorageRegistry } from "./session.js";

export class CredentiallessPartition {
  readonly network: BrowserNetworkStack;
  readonly localStorage: SessionStorageRegistry;
  readonly sessionStorage: SessionStorageRegistry;
  readonly #ports = new Set<MessagePort>();
  #disposed = false;

  constructor(base: BrowserNetworkStack, private readonly upstream?: MessagePort) {
    const links = upstream ? storagePortLinks(upstream) : undefined;
    const jar = links?.cookies ?? new CookieJar();
    this.localStorage = new SessionStorageRegistry(undefined, links?.local.link);
    this.sessionStorage = new SessionStorageRegistry(undefined, links?.session.link);
    links?.local.bind(update => this.localStorage.receive(update));
    links?.session.bind(update => this.sessionStorage.receive(update));
    this.network = base.forkCredentiallessPartition?.(jar) ?? createBrowserNetworkStack({
      jar, hsts: base.hsts, credentiallessPartition: true,
    });
  }

  readonly #connect = (port: MessagePort): void => {
    if (this.#disposed) return port.close();
    if (this.upstream) {
      this.upstream.postMessage({ area: "child", port }, [port]);
      return;
    }
    this.#ports.add(port);
    port.once("close", () => this.#ports.delete(port));
    connectStoragePort(port, new BrowserLocalStorage(this.localStorage),
      new BrowserLocalStorage(this.sessionStorage), this.network.jar, this.#connect);
  };

  openPort(): MessagePort {
    const { port1, port2 } = new MessageChannel();
    this.#connect(port1);
    return port2;
  }

  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    this.network.dispose?.();
    this.upstream?.close();
    for (const port of this.#ports) port.close();
    this.#ports.clear();
  }
}
