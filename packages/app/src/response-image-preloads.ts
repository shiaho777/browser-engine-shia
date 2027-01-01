export function responseImagePreloads(header: string | undefined): readonly ReadonlyMap<string, string>[] {
  if (header === undefined) return [];
  const links: Map<string, string>[] = [];
  const token = /[!#$%&'*+.^_`|~\da-z-]+/iy;
  const quoted = /"((?:[^\r\n"\\]|\\[^\r\n])*)"/y;
  let offset = 0;

  const skipWhitespace = (): void => {
    while (header[offset] === " " || header[offset] === "\t") offset++;
  };
  const readToken = (): string | undefined => {
    token.lastIndex = offset;
    const match = token.exec(header);
    if (match === null) return undefined;
    offset = token.lastIndex;
    return match[0];
  };
  const readValue = (): string | undefined => {
    if (header[offset] !== '"') return readToken();
    quoted.lastIndex = offset;
    const match = quoted.exec(header);
    if (match === null) return undefined;
    offset = quoted.lastIndex;
    return match[1]!.replace(/\\(.)/g, "$1");
  };

  while (offset < header.length) {
    skipWhitespace();
    if (header[offset] === ",") {
      offset++;
      continue;
    }
    if (header[offset] !== "<") break;
    const end = header.indexOf(">", offset + 1);
    if (end === -1) break;
    const href = header.slice(offset + 1, end);
    const attrs = new Map([["href", href]]);
    offset = end + 1;
    skipWhitespace();
    while (header[offset] === ";") {
      offset++;
      skipWhitespace();
      const name = readToken()?.toLowerCase();
      if (name === undefined) return links;
      skipWhitespace();
      let value = "";
      if (header[offset] === "=") {
        offset++;
        skipWhitespace();
        const parsed = readValue();
        if (parsed === undefined) return links;
        value = parsed;
      }
      if (!attrs.has(name)) attrs.set(name, value);
      skipWhitespace();
    }
    if (offset < header.length && header[offset] !== ",") break;
    if (href !== "" && !/[\s<]/.test(href) && !attrs.has("anchor") &&
        attrs.get("rel")?.toLowerCase().split(/\s+/).includes("preload") === true &&
        attrs.get("as")?.toLowerCase() === "image") links.push(attrs);
  }
  return links;
}
