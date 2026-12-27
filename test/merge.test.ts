import assert from "node:assert/strict";
import test from "node:test";
import { mergeMarkdown } from "../src/plugin/merge";
test("Markdown edits in separate paragraphs merge without rewriting untouched whitespace", () => {
  const base = "# Plan\n\nalpha  \n\nbeta\n";
  assert.equal(
    mergeMarkdown(base, base.replace("alpha", "one"), base.replace("beta", "two")),
    "# Plan\n\none  \n\ntwo\n",
  );
});
test("overlapping replacements and two insertions at the same offset need a person", () => {
  assert.equal(mergeMarkdown("alpha\nbeta\n", "A\nbeta\n", "B\nbeta\n"), null);
  assert.equal(mergeMarkdown("top\nbottom", "top\nA\nbottom", "top\nB\nbottom"), null);
  assert.equal(mergeMarkdown("A\nB\nC", "A\nC", "A\nnew B\nC"), null);
});
test("insertions at separate offsets, identical edits and CRLF are preserved", () => {
  assert.equal(mergeMarkdown("a\nb\nc", "a\nx\nb\nc", "a\nb\ny\nc"), "a\nx\nb\ny\nc");
  assert.equal(mergeMarkdown("a\nb\nc\nd", "A\nb\nc\nd", "A\nb\nc\nD"), "A\nb\nc\nD");
  assert.equal(mergeMarkdown("A\r\nB\r\n", "1\r\nB\r\n", "A\r\n2\r\n"), "1\r\n2\r\n");
});
test("clearing a note or removing an ambiguous duplicate line needs review", () => {
  assert.equal(mergeMarkdown("one\ntwo\n", "", "one\ntwo\nnew\n"), null);
  assert.equal(mergeMarkdown("top\nX\nX\nend", "top\nX\nend", "top\nedited\nX\nend"), null);
  assert.equal(mergeMarkdown("top\nX\nX\nend", "top\nX\nend", "header\nX\nX\nend"), "header\nX\nend");
});
