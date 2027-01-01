export interface TextSelection {
  readonly start: number;
  readonly end: number;
  readonly direction: "none" | "forward" | "backward";
}

interface Edit<T> {
  readonly target: T;
  readonly generation: object | undefined;
  readonly start: number;
  readonly removed: string;
  readonly inserted: string;
  readonly before: TextSelection;
  readonly after: TextSelection;
}

const maximumEdits = 100;

function changedText(before: string, after: string): Pick<Edit<unknown>, "start" | "removed" | "inserted"> {
  let start = 0;
  const sharedLength = Math.min(before.length, after.length);
  while (start < sharedLength && before.charCodeAt(start) === after.charCodeAt(start)) start++;
  let beforeEnd = before.length;
  let afterEnd = after.length;
  while (beforeEnd > start && afterEnd > start && before.charCodeAt(beforeEnd - 1) === after.charCodeAt(afterEnd - 1)) {
    beforeEnd--;
    afterEnd--;
  }
  return { start, removed: before.slice(start, beforeEnd), inserted: after.slice(start, afterEnd) };
}

export class TextEditHistory<T> {
  readonly #undo: Edit<T>[] = [];
  readonly #redo: Edit<T>[] = [];
  #typing = false;

  endTyping(): void { this.#typing = false; }

  clear(): void {
    this.endTyping();
    this.#undo.length = 0;
    this.#redo.length = 0;
  }

  record(target: T, generation: object | undefined, beforeValue: string, value: string,
         before: TextSelection, after: TextSelection, typing: boolean): void {
    if (value === beforeValue) return;
    const change = changedText(beforeValue, value);
    const previous = this.#undo.at(-1);
    if (typing && this.#typing && previous?.target === target && previous.generation === generation && change.removed === "" &&
        previous.start + previous.inserted.length === change.start &&
        previous.after.start === before.start && previous.after.end === before.end) {
      this.#undo[this.#undo.length - 1] = { ...previous, inserted: previous.inserted + change.inserted, after };
    } else {
      this.#undo.push({ target, generation, ...change, before, after });
      if (this.#undo.length > maximumEdits) this.#undo.shift();
    }
    this.#typing = typing;
    this.#redo.length = 0;
  }

  replay(redo: boolean): {
    target: T;
    replace(value: string, generation: object | undefined): { value: string; selection: TextSelection } | undefined;
    commit(): boolean;
  } | undefined {
    this.endTyping();
    const source = redo ? this.#redo : this.#undo;
    const destination = redo ? this.#undo : this.#redo;
    const operation = source.at(-1);
    if (operation === undefined) return undefined;
    const from = redo ? operation.removed : operation.inserted;
    const to = redo ? operation.inserted : operation.removed;
    const { start } = operation;
    return {
      target: operation.target,
      replace(value, generation) {
        if (generation !== operation.generation || value.slice(start, start + from.length) !== from) return undefined;
        return {
          value: value.slice(0, start) + to + value.slice(start + from.length),
          selection: redo ? operation.after : operation.before,
        };
      },
      commit() {
        if (source.at(-1) !== operation) return false;
        source.pop();
        destination.push(operation);
        return true;
      },
    };
  }
}
