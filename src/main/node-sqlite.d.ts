declare module 'node:sqlite' {
  export class DatabaseSync {
    constructor(path: string, options?: { readOnly?: boolean })
    exec(sql: string): void
    prepare(sql: string): {
      run(...params: Array<string | number | bigint | null>): unknown
      get(...params: Array<string | number | bigint | null>): unknown
      all(...params: Array<string | number | bigint | null>): unknown[]
      iterate(...params: Array<string | number | bigint | null>): IterableIterator<Record<string, unknown>>
    }
    close(): void
  }
}
