import assert from "node:assert/strict";
import test from "node:test";
import { photoToShow, zoomForNewSize } from "../src/lightbox.ts";

test("a photo that is still listed stays open", () => {
  assert.equal(photoToShow([1, 2, 3], 2, [2, 3, 4]), 2);
});
test("a photo a mark took out of the filter gives way to the next one", () => {
  assert.equal(photoToShow([1, 2, 3], 2, [1, 3]), 3);
  assert.equal(photoToShow([1, 2, 3, 4], 2, [1, 4]), 4);
});
test("after the last one, the nearest before it", () => {
  assert.equal(photoToShow([1, 2, 3], 3, [1, 2]), 2);
});
test("the lightbox closes only when no photo is left", () => {
  assert.equal(photoToShow([1], 1, []), null);
});
test("the picture keeps its size on screen when one of another size takes its place", () => {
  assert.equal(zoomForNewSize(4, 480, 4800), 0.4);
  assert.equal(zoomForNewSize(1, 5184, 5184), 1);
  assert.equal(zoomForNewSize(1.15, 5184, 5184), 1.15);
});
test("Fit stays Fit, and the first picture changes nothing", () => {
  assert.equal(zoomForNewSize(null, 480, 4800), null);
  assert.equal(zoomForNewSize(1, 0, 4800), 1);
});
