import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { englishText, errorText } from "../src/importTexts.ts";
import { formatBytes, formatDuration, setLocale } from "../src/format.ts";

test("plurals and placeholders", () => {
  assert.equal(englishText("inLibrary", { n: 1, count: "1" }), "1 photo in library");
  assert.equal(englishText("inLibrary", { n: 1200, count: "1,200" }), "1,200 photos in library");
  assert.equal(englishText("usedOf", { used: "1 GB", total: "2 GB" }), "1 GB of 2 GB");
});

test("errors from the Rust side are recognized, with their details", () => {
  const key = (m) => errorText((k, v) => `${k}|${JSON.stringify(v ?? {})}`, m);
  assert.equal(key("/a: b is not available: No such file (os error 2)"), 'errNotAvailableWhy|{"path":"/a: b","error":"No such file (os error 2)"}');
  assert.equal(key("Destination /x does not exist"), 'errDestMissing|{"path":"/x"}');
  assert.equal(key("Rename failed: busy (after 3 attempts)"), 'errWrite|{"error":"busy (after 3 attempts)"}');
  assert.equal(key("Short read: 10 of 20 bytes"), 'errShortRead|{"n":"10","total":"20"}');
  assert.equal(key("something else"), "something else");
});

test("every message the Rust side makes for the page is recognized", () => {
  // not shown in the page: programming errors, skipped files' reasons and video thumbnails
  const hidden = /^(Unknown |Invalid photo|Not a video|Journal error|No date available|Already in destination|Marked as imported|Failed to)/;
  const missed = [];
  for (const file of ["grants", "immich", "import", "lib"]) { // each file up to its tests
    const src = readFileSync(new URL(`../src-tauri/plugin/src/${file}.rs`, import.meta.url), "utf8").split(/^mod tests/m)[0];
    for (const m of src.matchAll(/(?:Err\(|error\(|fail\(|format!\(|ok_or\(|Some\(|KEY_FOR_\w+: &str = |^\s+)"((?:[A-Z{])[^"]* [^"]*)"/gm)) {
      const message = m[1].replace("{REQUIRED_PERMISSION}", "asset.read").replace("{code}", "500").replace(/\{n\} of \{\}/, "1 of 2").replace(/\{[^}]*\}/g, "x");
      if (hidden.test(message) || message.startsWith("x (after") || message.startsWith("M.Zuiko") || /^(Import from|Import into)/.test(message)) continue;
      if (errorText(() => "known", message) !== "known") missed.push(`${file}.rs: ${message}`);
    }
  }
  assert.deepEqual(missed, []);
});

test("sizes and times follow the language", () => {
  setLocale("de");
  assert.equal(formatBytes(1.5 * 1024 ** 3), "1,5 GB");
  setLocale("en");
  assert.equal(formatBytes(1.5 * 1024 ** 3), "1.5 GB");
  assert.equal(formatDuration(125), "2m 5s");
});
