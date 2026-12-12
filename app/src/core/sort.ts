import type { DictionaryEntry } from "./types";

// 登録の並び順です。分類（Primary→Secondary）→読み順で、一覧の表示と
// 出力ファイルの両方で使います。出力もこの順にそろえることで、
// ファイル側でも分類ごとにまとまって読めるようにします。
export function compareEntries(a: DictionaryEntry, b: DictionaryEntry): number {
  return (
    a.primary.localeCompare(b.primary, "ja") ||
    a.secondary.localeCompare(b.secondary, "ja") ||
    a.reading.localeCompare(b.reading, "ja")
  );
}

// 並び替えたコピーを返します（元の配列は変更しません）。キーが同じ
// 登録同士は、元の順序のままにします。
export function sortEntries(entries: readonly DictionaryEntry[]): DictionaryEntry[] {
  return [...entries].sort(compareEntries);
}
