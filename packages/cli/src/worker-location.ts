export function workerLocation(href: string) {
  const url = new URL(href);
  return Object.freeze({
    href: url.href,
    origin: url.origin,
    protocol: url.protocol,
    host: url.host,
    hostname: url.hostname,
    port: url.port,
    pathname: url.pathname,
    search: url.search,
    hash: url.hash,
    toString: () => url.href,
  });
}
