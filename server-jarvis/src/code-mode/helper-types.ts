export interface HelperSummary {
  name: string;
  signature: string;
  doc: string;
  version: number;
  quarantined: boolean;
}

export interface HelperDefinition {
  name: string;
  source: string;
  doc: string;
}

export type DefineHelperResult = { ok: true; version: number } | { ok: false; error: string };

export interface HelperRun {
  helpers: Array<HelperSummary & { source: string }>;
  define(input: HelperDefinition, wallDeadlineAt?: () => number): Promise<DefineHelperResult>;
  recordFailure(name: string, version: number, count: number): void;
}

export interface HelperLibrary {
  list(): HelperSummary[];
  source(name: string): string | undefined;
  define(input: HelperDefinition): Promise<DefineHelperResult>;
  recordFailure(name: string): void;
  withRun<T>(run: (library: HelperRun) => Promise<T>): Promise<T>;
}
