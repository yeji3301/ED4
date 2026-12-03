// PPF(PlayStation Patch Format) 1.0 / 2.0 / 3.0 패치 적용기
// PPF는 원본의 정해진 위치 바이트를 덮어쓰기만 하므로(크기 변화 없음) 조각 단위로 처리함
"use strict";
(function (root) {
  class PatchError extends Error { constructor(code, msg) { super(msg || code); this.code = code; } }
  const u32 = (b, p) => (b[p] | (b[p + 1] << 8) | (b[p + 2] << 16) | (b[p + 3] << 24)) >>> 0;
  const ascii = (b, a, n) => Array.from(b.subarray(a, a + n), c => String.fromCharCode(c)).join("");

  function findDiz(b, from) {
    // 끝부분에 붙는 설명 파일(FILE_ID.DIZ): "@BEGIN_FILE_ID.DIZ ... @END_FILE_ID.DIZ"
    const tag = [64, 66, 69, 71, 73, 78, 95, 70, 73, 76, 69, 95, 73, 68, 46, 68, 73, 90]; // @BEGIN_FILE_ID.DIZ
    const lo = Math.max(from, b.length - 70000);
    for (let i = b.length - tag.length; i >= lo; i--) {
      let ok = true;
      for (let k = 0; k < tag.length; k++) if (b[i + k] !== tag[k]) { ok = false; break; }
      if (ok && ascii(b, i, b.length - i).includes("@END_FILE_ID.DIZ")) return i;
    }
    return -1;
  }

  /** 패치 내용 읽기 → { version, description, origSize, block, blockOffset, recs } */
  function parse(b) {
    const magic = ascii(b, 0, 5);
    if (!/^PPF[123]0$/.test(magic)) throw new PatchError("NOTPPF", "PPF 패치 파일이 아니에요");
    const version = +magic[3];
    const description = ascii(b, 6, 50).replace(/[\s\0]+$/, "");
    let start, origSize = 0, block = null, blockOffset = 0x9320, undo = false, wide = false;
    if (version === 1) start = 56;
    else if (version === 2) {
      origSize = u32(b, 56); block = b.subarray(60, 1084); start = 1084;
    } else {
      const imageType = b[56], hasBlock = b[57] === 1; undo = b[58] === 1; wide = true;
      blockOffset = imageType === 1 ? 0x80A0 : 0x9320;
      if (hasBlock) { block = b.subarray(60, 1084); start = 1084; } else start = 60;
    }
    let end = b.length;
    if (version > 1) { const d = findDiz(b, start); if (d >= 0) end = d; }
    const offs = [], lens = [], pos = [];
    let p = start;
    while (p < end) {
      let off;
      if (wide) { off = u32(b, p) + u32(b, p + 4) * 4294967296; p += 8; } else { off = u32(b, p); p += 4; }
      if (p >= end) throw new PatchError("CORRUPT", "패치 파일이 손상됐어요");
      const len = b[p++];
      if (p + len > end) throw new PatchError("CORRUPT", "패치 파일이 손상됐어요");
      offs.push(off); lens.push(len); pos.push(p);
      p += len * (undo ? 2 : 1);
    }
    // 기록끼리 겹치면 나중 기록이 이겨야 하므로 파일 속 순서를 그대로 유지
    return {
      version, description, origSize, block, blockOffset,
      recs: { off: offs, len: lens, pos },
      maxEnd: offs.reduce((m, o, i) => Math.max(m, o + lens[i]), 0),
    };
  }

  /** 원본 확인용 비교 블록 검사: true/false, 블록이 없으면 null */
  async function checkBlock(info, readSrc, srcSize) {
    if (!info.block) return null;
    if (srcSize < info.blockOffset + 1024) return false;
    const got = await readSrc(info.blockOffset, 1024);
    for (let i = 0; i < 1024; i++) if (got[i] !== info.block[i]) return false;
    return true;
  }

  /**
   * 적용: 원본을 chunkSize 단위로 읽어 고친 뒤 순서대로 writeOut 에 넘김
   * readChunk(i) → Uint8Array (i번째 조각, 복사본이어도 되고 수정해도 됨)
   */
  async function apply(patch, info, srcSize, nChunks, chunkSize, readChunk, writeOut, onProgress) {
    const { off, len, pos } = info.recs; const N = off.length;
    if (info.maxEnd > srcSize) throw new PatchError("RANGE", "원본 파일이 패치보다 작아요 (다른 버전의 게임이에요)");
    // 조각별로 해당 기록 번호를 (파일 속 순서대로) 모아둠
    const buckets = Array.from({ length: nChunks }, () => []);
    for (let j = 0; j < N; j++) {
      if (!len[j]) continue;
      const c0 = Math.floor(off[j] / chunkSize), c1 = Math.floor((off[j] + len[j] - 1) / chunkSize);
      for (let c = c0; c <= c1 && c < nChunks; c++) buckets[c].push(j);
    }
    let last = Date.now();
    for (let c = 0; c < nChunks; c++) {
      const cs = c * chunkSize;
      const data = await readChunk(c);
      const ce = cs + data.length;
      for (const j of buckets[c]) {
        const a = Math.max(off[j], cs), z = Math.min(off[j] + len[j], ce);
        if (z <= a) continue;
        data.set(patch.subarray(pos[j] + (a - off[j]), pos[j] + (z - off[j])), a - cs);
      }
      buckets[c] = null;
      await writeOut(data);
      if (onProgress) onProgress((c + 1) / nChunks);
      if (Date.now() - last > 50) { await new Promise(r => setTimeout(r, 0)); last = Date.now(); }
    }
  }

  root.PPF = { parse, checkBlock, apply, PatchError };
})(typeof window !== "undefined" ? window : globalThis);
