interface Alternative {
  readonly port: number;
  readonly expires: number;
  readonly retryAfter: number;
}

const maxAlternatives = 64;

export class Http3Alternatives {
  readonly #origins = new Map<string, Alternative>();

  observe(url: URL, value: string | undefined, age: string | undefined): void {
    if (value === undefined || url.protocol !== "https:") return;
    if (value.trim() === "clear") {
      this.#origins.delete(url.origin);
      return;
    }
    const entries = value.match(/(?:[^,"]|"[^"]*")+/g) ?? [];
    for (const entry of entries) {
      const match = /^\s*h3\s*=\s*"([^"]*):(\d+)"\s*((?:;[^,]*)?)$/i.exec(entry);
      if (match === null) continue;
      const [, host, portText, parameters] = match;
      if (host !== "" && host?.toLowerCase() !== url.hostname.toLowerCase()) continue;
      const port = Number(portText);
      if (port < 1 || port > 65535) continue;
      const seconds = Number(/(?:^|;)\s*ma\s*=\s*"?([0-9]+)"?\s*(?:;|$)/i.exec(parameters ?? "")?.[1] ?? 86400);
      const lifetime = Math.min(86400, seconds) - Math.max(0, Number(age ?? 0));
      if (!(lifetime > 0)) {
        this.#origins.delete(url.origin);
        return;
      }
      const previous = this.#origins.get(url.origin);
      this.#origins.delete(url.origin);
      this.#origins.set(url.origin, {
        port, expires: Date.now() + lifetime * 1000, retryAfter: previous?.port === port ? previous.retryAfter : 0,
      });
      if (this.#origins.size > maxAlternatives) this.#origins.delete(this.#origins.keys().next().value!);
      return;
    }
  }

  port(url: URL): number | null {
    const route = this.#origins.get(url.origin);
    if (route === undefined) return null;
    const now = Date.now();
    if (route.expires <= now) this.#origins.delete(url.origin);
    return route.expires > now && route.retryAfter <= now ? route.port : null;
  }

  failed(url: URL, port: number): void {
    const route = this.#origins.get(url.origin);
    if (route?.port === port) this.#origins.set(url.origin, { ...route, retryAfter: Date.now() + 60_000 });
  }
}
