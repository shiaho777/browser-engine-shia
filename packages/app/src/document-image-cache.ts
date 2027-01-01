export class DocumentImageCache extends Map<string, Uint8Array> {
  #bytes = 0;
  #reserve = 24 * 1024 * 1024;
  #items = 512;
  #growth = 0;
  #protected: string | undefined;
  #revision = 0;

  constructor(documentImage?: readonly [string, Uint8Array]) {
    super();
    if (documentImage) {
      this.#protected = documentImage[0];
      this.set(...documentImage);
    }
  }

  get revision(): number { return this.#revision; }
  get byteLength(): number { return this.#bytes; }

  get shouldTrim(): boolean {
    return this.#growth > 0 && (this.size > this.#items || this.#bytes > this.#reserve);
  }

  setBackground(background: boolean): void {
    this.#reserve = (background ? 2 : 24) * 1024 * 1024;
    this.#items = background ? 64 : 512;
    if (background) this.#growth++;
  }

  divideBudget(hidden: number): boolean {
    if (this.#items > 64) return false;
    const reserve = Math.max(256 * 1024, Math.floor(4 * 1024 * 1024 / Math.max(2, hidden)));
    const items = Math.max(12, Math.floor(128 / Math.max(2, hidden)));
    if (reserve !== this.#reserve || items !== this.#items) this.#growth++;
    this.#reserve = reserve;
    this.#items = items;
    return this.shouldTrim;
  }

  override set(key: string, value: Uint8Array): this {
    const prior = super.get(key);
    if (prior === value) return this;
    if (prior) super.delete(key);
    this.#bytes += value.byteLength - (prior?.byteLength ?? 0);
    this.#revision++;
    this.#growth++;
    return super.set(key, value);
  }

  override delete(key: string): boolean {
    const prior = super.get(key);
    if (!prior) return false;
    this.#bytes -= prior.byteLength;
    return super.delete(key);
  }

  override clear(): void {
    super.clear();
    this.#bytes = this.#growth = 0;
  }

  trim(active: ReadonlySet<string>): void {
    if (!this.shouldTrim) return;
    for (const key of this.keys()) {
      if (!this.shouldTrim) break;
      if (key !== this.#protected && !active.has(key)) this.delete(key);
    }
    this.#growth = 0;
  }
}
