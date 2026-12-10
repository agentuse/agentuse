import { describe, expect, it } from "bun:test";
import { BundleWatch, type BundleStamp } from "./bundle-watch";

const launched: BundleStamp = { ino: 1, size: 100, mtimeMs: 1_000 };

function watchOver(stamps: (BundleStamp | undefined)[]): BundleWatch {
  let index = 0;
  return new BundleWatch(() => stamps[Math.min(index++, stamps.length - 1)]);
}

describe("bundle watch", () => {
  it("stays quiet while the files are the ones the app started from", () => {
    expect(watchOver([launched, { ...launched }]).replaced()).toBe(false);
  });

  it("notices a new copy on the same path, even one of the same size", () => {
    expect(watchOver([launched, { ...launched, ino: 2 }]).replaced()).toBe(true);
    expect(watchOver([launched, { ...launched, mtimeMs: 2_000 }]).replaced()).toBe(true);
    expect(watchOver([launched, { ...launched, size: 101 }]).replaced()).toBe(true);
  });

  it("says nothing while the files are mid-swap, then notices the new copy", () => {
    const watch = watchOver([launched, undefined, { ...launched, ino: 2 }]);
    expect(watch.replaced()).toBe(false);
    expect(watch.replaced()).toBe(true);
  });

  it("says nothing when the app has no packaged bundle", () => {
    expect(watchOver([undefined, launched]).replaced()).toBe(false);
  });
});
