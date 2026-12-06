/**
 * The local llama.cpp server is launched with one slot (`-np 1`). A keep-warm
 * ping on that slot throws away the chat prompt cache, and aborting the ping
 * when the chat needs the slot shows up as a connection reset after a long
 * prefill. Chat turns hold the slot so keep-warm waits.
 */
let depth = 0;

export function enterLocalSlot(): () => void {
  depth += 1;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    depth = Math.max(0, depth - 1);
  };
}

export function localSlotBusy(): boolean {
  return depth > 0;
}

export function __resetLocalSlotForTests(): void {
  depth = 0;
}
