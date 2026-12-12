import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { sortEntries } from "../src/core/sort";
import type { DictionaryEntry } from "../src/core/types";

function entry(partial: Partial<DictionaryEntry>): DictionaryEntry {
  return { primary: "", secondary: "", reading: "", word: "", pos: "名詞", comment: "", ...partial };
}

describe("sortEntries", () => {
  it("分類（Primary→Secondary）→読み順に並べ替える", () => {
    const entries = [
      entry({ primary: "か行", reading: "か" }),
      entry({ primary: "あ行", secondary: "い", reading: "あ" }),
      entry({ primary: "あ行", secondary: "あ", reading: "う" }),
      entry({ primary: "あ行", secondary: "あ", reading: "あ" }),
    ];
    assert.deepEqual(
      sortEntries(entries).map((e) => `${e.primary}/${e.secondary}/${e.reading}`),
      ["あ行/あ/あ", "あ行/あ/う", "あ行/い/あ", "か行//か"],
    );
  });

  it("キーが同じ登録同士は元の順序のままで、元の配列は変更しない", () => {
    const entries = [
      entry({ primary: "分類", reading: "よみ", word: "先" }),
      entry({ primary: "分類", reading: "よみ", word: "後" }),
    ];
    const sorted = sortEntries(entries);
    assert.deepEqual(
      sorted.map((e) => e.word),
      ["先", "後"],
    );
    assert.notEqual(sorted, entries);
  });
});
