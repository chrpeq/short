// The one SQLite binding: Node's built-in `node:sqlite` (stable enough to run
// without an experimental warning from Node 24). Using the built-in module
// removes the only native dependency, so an install needs no compiler, no
// prebuilt binary download and no rebuild after a Node upgrade.
//
// `Db` adds the two conveniences the rest of the code relies on and the
// built-in class lacks: nestable transactions and the opened path.

import { existsSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

export type OpenOptions = {
  /** Open read-only. The file must already exist. */
  readOnly?: boolean;
  /** Refuse to create the file when it is missing. */
  mustExist?: boolean;
};

export class DatabaseOpenError extends Error {
  constructor(readonly path: string, message: string) {
    super(message);
    this.name = 'DatabaseOpenError';
  }
}

export class Db extends DatabaseSync {
  /** The path this handle was opened on. */
  readonly name: string;
  #savepoint = 0;

  constructor(path: string, options: OpenOptions = {}) {
    if ((options.readOnly || options.mustExist) && !existsSync(path)) {
      throw new DatabaseOpenError(path, `database file does not exist: ${path}`);
    }
    // A five-second busy timeout lets a CLI-triggered write wait for the
    // service's transaction instead of failing at once with SQLITE_BUSY.
    super(path, { readOnly: options.readOnly ?? false, timeout: 5000, enableForeignKeyConstraints: true });
    this.name = path;
  }

  /** Wrap `fn` so each call runs as one unit: BEGIN/COMMIT at the outermost
   * level, a SAVEPOINT when already inside a transaction. A throw rolls back
   * exactly that level and rethrows, so a caller that nests (a candidate
   * decision creating an entry, a sync replay applying a lifecycle action)
   * keeps its own all-or-nothing outcome. */
  transaction<A extends unknown[], R>(fn: (...args: A) => R): (...args: A) => R {
    return (...args: A): R => {
      const outermost = !this.isTransaction;
      const name = `short_sp_${++this.#savepoint}`;
      this.exec(outermost ? 'BEGIN' : `SAVEPOINT ${name}`);
      let result: R;
      try {
        result = fn(...args);
      } catch (error) {
        this.exec(outermost ? 'ROLLBACK' : `ROLLBACK TO ${name}; RELEASE ${name}`);
        throw error;
      }
      this.exec(outermost ? 'COMMIT' : `RELEASE ${name}`);
      return result;
    };
  }
}
