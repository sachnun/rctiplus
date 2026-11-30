import { describe, expect, test } from "bun:test";
import { background, drainBackground, handOffBackground } from "../src/background.js";

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

describe("background", () => {
  test("drain returns pending tasks and clears the set", async () => {
    const first = deferred();
    background(first.promise);
    const drained = drainBackground();
    expect(drained.length).toBe(1);
    expect(drainBackground().length).toBe(0);
    first.resolve();
    await Promise.allSettled(drained);
  });

  test("handOff hands tasks and tasks spawned by them to waitUntil", async () => {
    const handed: Promise<unknown>[] = [];
    const waitUntil = (promise: Promise<unknown>): void => {
      handed.push(promise);
    };
    const first = deferred();
    background(first.promise);
    handOffBackground(waitUntil);
    expect(handed.length).toBe(1);
    const nested = deferred();
    background(nested.promise);
    first.resolve();
    await handed[0];
    expect(handed.length).toBe(2);
    nested.resolve();
    await Promise.allSettled(handed);
  });

  test("handOff without a waitUntil is a safe no-op", async () => {
    background(Promise.reject(new Error("ignored")));
    expect(() => handOffBackground(() => undefined)).not.toThrow();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
});
