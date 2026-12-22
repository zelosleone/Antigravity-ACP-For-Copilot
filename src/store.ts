import type * as vscode from 'vscode';

/**
 * What the extension keeps across windows and restarts. It stores one thing after the other: VS Code
 * loses what it gets a millisecond or two after something else, while it is still storing that.
 */
export class Store {
  private readonly unsaved = new Map<string, unknown>();
  private last = Promise.resolve();

  constructor(private readonly memento: vscode.Memento) {}

  get<T>(key: string, fallback: T): T {
    return this.unsaved.has(key) ? (this.unsaved.get(key) as T) : this.memento.get(key, fallback);
  }

  set(key: string, value: unknown): void {
    this.unsaved.set(key, value);
    const save = async () => {
      await this.memento.update(key, value);
      if (this.unsaved.get(key) === value) this.unsaved.delete(key);
    };
    this.last = this.last.then(save, save);
  }
}
