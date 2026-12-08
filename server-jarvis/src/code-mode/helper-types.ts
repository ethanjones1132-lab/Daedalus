export interface HelperSummary {
  name: string;
  signature: string;
  doc: string;
  version: number;
  quarantined: boolean;
}

export interface HelperLibrary {
  list(): HelperSummary[];
  source(name: string): string | undefined;
  define(input: { name: string; source: string; doc: string }): { ok: true; version: number } | { ok: false; error: string };
  recordFailure(name: string): void;
}
