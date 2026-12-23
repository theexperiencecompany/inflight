import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { paced } from "../src/lib/reload-pace.ts";

/** Lets finished loads settle; timers are mocked, promises are not. */
const settle = async () => {
  for (let i = 0; i < 5; i++) await Promise.resolve();
};

test("a burst of changes becomes one load now and one after the wait", async () => {
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 });
  let loads = 0;
  const ask = paced(async () => void loads++, 10_000, () => false);
  for (let i = 0; i < 50; i++) ask();
  await settle();
  assert.equal(loads, 1);
  mock.timers.tick(9_999);
  await settle();
  assert.equal(loads, 1);
  mock.timers.tick(1);
  await settle();
  assert.equal(loads, 2);
  mock.timers.tick(60_000);
  await settle();
  assert.equal(loads, 2, "nothing new was announced");
  mock.timers.reset();
});

test("a slow load is never overtaken by a second one", async () => {
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 });
  let running = 0;
  let most = 0;
  let finish = () => {};
  const ask = paced(
    () => {
      most = Math.max(most, ++running);
      return new Promise<void>((resolve) => {
        finish = () => {
          running--;
          resolve();
        };
      });
    },
    10_000,
    () => false,
  );
  ask();
  mock.timers.tick(30_000);
  ask();
  await settle();
  assert.equal(most, 1);
  finish();
  await settle();
  assert.equal(running, 1, "the change that came meanwhile is loaded next");
  assert.equal(most, 1);
  mock.timers.reset();
});

test("a hidden board loads nothing, then catches up when seen", async () => {
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 });
  let isHidden = true;
  let loads = 0;
  const ask = paced(async () => void loads++, 10_000, () => isHidden);
  ask();
  mock.timers.tick(600_000);
  await settle();
  assert.equal(loads, 0);
  isHidden = false;
  ask();
  await settle();
  assert.equal(loads, 1);
  mock.timers.reset();
});
