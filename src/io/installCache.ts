import { existsSync, renameSync, rmSync, statSync } from "node:fs";

// Imports node:fs only: the third-party agents' release.ts files download into the cache through
// these, and an import of src/core/ from there would close a cycle back to their registry.

export function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/**
 * Moves the checked `payload` into the cache folder `root`, where another process may be
 * installing the same release at the same time: several concurrent build or deploy commands each
 * download into their own work folder. A complete `root` only ever appears through a rename of a
 * complete payload, and a process that loses the race keeps the winner's copy and drops its own.
 * `root` is removed only when the rename fails and `installed()` does not hold, as for a folder an
 * interrupted install left. Another process can finish its install between that check and the
 * removal; the removal then takes that install away while its command may still be reading it, and
 * this process's own payload replaces it.
 */
export function publishInstall(payload: string, root: string, installed: () => boolean): void {
  if (installed()) return;
  try {
    renameSync(payload, root);
    return;
  } catch (error) {
    // `root` exists: EEXIST or ENOTEMPTY, or EPERM on Windows. It holds the install of a process
    // that renamed its payload first, or an incomplete folder from an interrupted install.
    if (installed()) return;
    if (!existsSync(root)) throw error;
  }
  // A concurrent process may remove the incomplete folder too.
  rmSync(root, { recursive: true, force: true });
  try {
    renameSync(payload, root);
  } catch (error) {
    if (!installed()) throw error;
  }
}
