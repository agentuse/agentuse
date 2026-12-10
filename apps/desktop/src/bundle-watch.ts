export interface BundleStamp {
  ino: number;
  size: number;
  mtimeMs: number;
}

/**
 * Tells when the app's files on disk are no longer the ones this process
 * started from. A running app keeps its old map of the bundle, so after a
 * new copy lands on the same path every page it loads fresh comes out as
 * the wrong bytes. A stamp that cannot be read (the files are mid-swap, or
 * this is not a packaged app) says nothing either way.
 */
export class BundleWatch {
  private readonly launched: BundleStamp | undefined;

  constructor(private readonly read: () => BundleStamp | undefined) {
    this.launched = read();
  }

  replaced(): boolean {
    const current = this.read();
    if (!this.launched || !current) return false;
    return current.ino !== this.launched.ino || current.size !== this.launched.size || current.mtimeMs !== this.launched.mtimeMs;
  }
}

export const BUNDLE_REPLACED_MESSAGE = "AgentUse was updated while it was open. Restart it to keep going.";
