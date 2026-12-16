declare module "pg" {
  export type QueryResultRow = Record<string, unknown>;

  export interface QueryResult<TRow extends QueryResultRow = QueryResultRow> {
    rows: TRow[];
    rowCount: number | null;
  }

  export interface PoolConfig {
    connectionString?: string;
    connectionTimeoutMillis?: number;
  }

  export class Client {
    constructor(config?: PoolConfig);
    connect(): Promise<void>;
    query<TRow extends QueryResultRow = QueryResultRow>(
      text: string,
      params?: unknown[],
    ): Promise<QueryResult<TRow>>;
    end(): Promise<void>;
  }

  export class Pool {
    constructor(config?: PoolConfig);
    query<TRow extends QueryResultRow = QueryResultRow>(
      text: string,
      params?: unknown[],
    ): Promise<QueryResult<TRow>>;
    query<TRow extends QueryResultRow = QueryResultRow>(config: {
      text: string;
      values?: unknown[];
      query_timeout?: number;
    }): Promise<QueryResult<TRow>>;
    end(): Promise<void>;
  }
}
