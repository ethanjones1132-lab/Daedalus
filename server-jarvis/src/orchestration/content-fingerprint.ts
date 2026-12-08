import { createHash } from "crypto";
import { promises as fs } from "fs";

export interface ContentFingerprint {
  path: string;
  exists: boolean;
  bytes: number;
  sha256: string | null;
}

export interface WriteEffectObservation {
  toolName: string;
  path: string;
  before: ContentFingerprint;
  after: ContentFingerprint;
  changed: boolean;
}

export interface WriteIntent {
  toolName: string;
  path: string;
  beforeSha256: string | null;
  afterSha256: string | null;
}

export interface WriteEffectSink {
  write_effects?: WriteEffectObservation[];
  /** Recorded before the bytes hit disk. An intent alone is not an effect. */
  onWriteIntent?: (intent: WriteIntent) => void;
  /** Recorded where the mutation settles, even if the maker never aggregates it. */
  onWriteSettled?: (effect: WriteEffectObservation) => void;
}

export function contentSha256(content: string | Uint8Array): string {
  return createHash("sha256").update(content).digest("hex");
}

export function fingerprintBytes(content: string | Uint8Array, path: string): ContentFingerprint {
  return {
    path,
    exists: true,
    bytes: typeof content === "string" ? Buffer.byteLength(content, "utf8") : content.byteLength,
    sha256: contentSha256(content),
  };
}

export async function fingerprintFile(path: string): Promise<ContentFingerprint> {
  try {
    return fingerprintBytes(await fs.readFile(path), path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") throw error;
    return { path, exists: false, bytes: 0, sha256: null };
  }
}

export function noteWriteIntent(sink: WriteEffectSink, intent: WriteIntent): void {
  sink.onWriteIntent?.(intent);
}

export function recordWriteEffect(
  sink: WriteEffectSink,
  observation: Omit<WriteEffectObservation, "changed">,
): void {
  const effect = {
    ...observation,
    changed: observation.before.sha256 !== observation.after.sha256
      || observation.before.exists !== observation.after.exists,
  };
  if (sink.write_effects) sink.write_effects.push(effect);
  sink.onWriteSettled?.(effect);
}

export function hasContentDelta(observations: readonly WriteEffectObservation[]): boolean {
  return observations.some((observation) => observation.changed);
}
