import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  codeChallengeOf,
  detectDropboxConflict,
  isDropboxBaseline,
  type DropboxBaseline,
} from "../src/drive-dropbox";

describe("DropboxのPKCE", () => {
  it("RFC 7636 のテストベクトルと一致する", async () => {
    // RFC 7636 Appendix B の検証子とチャレンジの組です。
    assert.equal(
      await codeChallengeOf("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"),
      "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",
    );
  });
});

describe("Dropboxの競合確認の控え", () => {
  const base: DropboxBaseline = {
    id: "id:abc",
    rev: "0123456789",
    updatedAt: "2026-11-30T00:00:00Z",
  };

  it("正しい形を受け付け、壊れた値を弾く", () => {
    assert.equal(isDropboxBaseline(base), true);
    assert.equal(isDropboxBaseline({ id: "id:abc", rev: "0" }), false);
    assert.equal(isDropboxBaseline({ id: 1, rev: "0", updatedAt: "x" }), false);
    assert.equal(isDropboxBaseline(null), false);
    assert.equal(isDropboxBaseline("x"), false);
  });

  it("競合の判定が Google Drive版と同じ考え方になる", () => {
    assert.equal(detectDropboxConflict(null, null), false);
    assert.equal(detectDropboxConflict(base, null), false);
    // 控えがないのにクラウド側に正本がある場合は、上書きになるので競合です。
    assert.equal(detectDropboxConflict(null, { id: base.id, updatedAt: base.updatedAt }), true);
    assert.equal(detectDropboxConflict(base, { id: base.id, updatedAt: base.updatedAt }), false);
    assert.equal(
      detectDropboxConflict(base, { id: base.id, updatedAt: "2026-11-30T01:00:00Z" }),
      true,
    );
    assert.equal(
      detectDropboxConflict(base, { id: "id:xyz", updatedAt: base.updatedAt }),
      true,
    );
  });
});
