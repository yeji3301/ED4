// xdelta(VCDIFF, RFC 3284) 패치 적용기 — 순수 자바스크립트
// - 창(window) 단위로 풀어서 메모리를 적게 씀 (원본은 필요한 구간만 읽음)
// - xdelta3 확장: 앱 헤더, 창마다 Adler-32 검사, DJW 2차 압축 지원
"use strict";
(function (root) {
  const NOOP = 0, ADD = 1, RUN = 2, COPY = 3;
  // 기본 명령 코드표 (RFC 3284 5.6)
  const T = [];
  T.push([RUN, 0, 0, NOOP, 0, 0]);
  for (let s = 0; s <= 17; s++) T.push([ADD, s, 0, NOOP, 0, 0]);
  for (let m = 0; m < 9; m++) { T.push([COPY, 0, m, NOOP, 0, 0]); for (let s = 4; s <= 18; s++) T.push([COPY, s, m, NOOP, 0, 0]); }
  for (let m = 0; m < 6; m++) for (let a = 1; a <= 4; a++) for (let c = 4; c <= 6; c++) T.push([ADD, a, 0, COPY, c, m]);
  for (let m = 6; m < 9; m++) for (let a = 1; a <= 4; a++) T.push([ADD, a, 0, COPY, 4, m]);
  for (let m = 0; m < 9; m++) T.push([COPY, 4, m, ADD, 1, 0]);
  if (T.length !== 256) throw new Error("code table");

  class PatchError extends Error { constructor(code, msg) { super(msg || code); this.code = code; } }
  const bad = () => new PatchError("CORRUPT", "패치 파일이 손상됐어요");

  function vint(b, p) {
    let v = 0;
    for (let k = 0; k < 9; k++) {
      const c = b[p.i++];
      if (c === undefined) throw bad();
      v = v * 128 + (c & 127);
      if (!(c & 128)) return v;
    }
    throw bad();
  }

  function adler32(u8) {
    let a = 1, b = 0;
    const n = u8.length;
    for (let i = 0; i < n;) {
      const end = Math.min(n, i + 5552);
      for (; i < end; i++) { a += u8[i]; b += a; }
      a %= 65521; b %= 65521;
    }
    return ((b << 16) | a) >>> 0;
  }

  // ───── DJW 2차 압축 해제 (xdelta3-djw.h 를 옮김) ─────
  const DJW_MAX_CODELEN = 20, DJW_TOTAL_CODES = 22, DJW_BASIC_CODES = 5, DJW_RUN_CODES = 2;
  const DJW_EXTRA_12OFFSET = 7, DJW_EXTRA_CODE_BITS = 4, DJW_GROUP_BITS = 3, DJW_SECTORSZ_MULT = 5;
  const DJW_SECTORSZ_BITS = 5, DJW_MAX_CLCLEN = 15, DJW_CLCLEN_BITS = 4, DJW_MAX_GBCLEN = 7, DJW_GBCLEN_BITS = 3;
  const ENC12EXTRA = [9, 10, 3, 11, 2, 12, 13, 1, 14, 15, 16, 17, 18, 19, 20];
  const ENC12BASIC = [4, 5, 6, 7, 8];
  const AL = 256;

  class Bits {
    constructor(buf) { this.buf = buf; this.i = 0; this.cur = 0; this.mask = 0x100; }
    next() { if (this.i >= this.buf.length) throw bad(); this.cur = this.buf[this.i++]; this.mask = 1; }
    bits(n) {
      let v = 0;
      for (let k = n - 1; k >= 0; k--) {
        if (this.mask === 0x100) this.next();
        if (this.cur & this.mask) v |= (1 << k);
        this.mask <<= 1;
      }
      return v;
    }
  }
  function buildDecoder(asize, absMax, clen) {
    const nr = new Array(absMax + 2).fill(0);
    for (let i = 0; i < asize; i++) { if (clen[i] > absMax) throw bad(); nr[clen[i]]++; }
    let minc = 1; while (minc <= absMax && !nr[minc]) minc++;
    let maxc = absMax; while (maxc > 0 && !nr[maxc]) maxc--;
    const base = new Array(absMax + 2).fill(0), limit = new Array(absMax + 2).fill(0), tb = new Array(absMax + 2).fill(0);
    const inorder = new Uint8Array(Math.max(asize, 1));
    if (maxc === 0) return { inorder, base, limit, minc, maxc };
    tb[minc] = 0; base[minc] = 0; limit[minc] = nr[minc] - 1;
    for (let i = minc + 1; i <= maxc; i++) {
      const last = (limit[i - 1] + 1) * 2;
      tb[i] = tb[i - 1] + nr[i - 1];
      limit[i] = last + nr[i] - 1;
      base[i] = last - tb[i];
    }
    for (let i = 0; i < asize; i++) { const l = clen[i]; if (l) inorder[tb[l]++] = i; }
    return { inorder, base, limit, minc, maxc };
  }
  function decSym(bs, d, maxSym) {
    let code = 0, bits = 0;
    for (;;) {
      if (bs.mask === 0x100) bs.next();
      if (bits === d.maxc) throw bad();
      bits++;
      code = code * 2 + ((bs.cur & bs.mask) ? 1 : 0);
      bs.mask <<= 1;
      if (bits >= d.minc && code <= d.limit[bits]) break;
    }
    if (d.base[bits] <= code) { const off = code - d.base[bits]; if (off <= maxSym) return d.inorder[off]; }
    throw bad();
  }
  function updMtf(mtf, i) { const s = mtf[i]; for (let k = i; k; k--) mtf[k] = mtf[k - 1]; mtf[0] = s; return s; }
  function dec12(bs, d, mtfvals, elts, skip, values) {
    let n = 0, rep = 0, mtf = 0, s = 0;
    while (n < elts) {
      if (skip && n >= skip && values[n - skip] === 0) { values[n++] = 0; continue; }
      if (rep) { values[n++] = mtfvals[0]; rep--; continue; }
      if (mtf) { values[n++] = updMtf(mtfvals, mtf); mtf = 0; continue; }
      mtf = decSym(bs, d, DJW_TOTAL_CODES);
      if (mtf <= 1) { rep = (mtf + 1) << s; mtf = 0; s++; } else { mtf -= 1; s = 0; }
    }
    if (rep) throw bad();
  }
  function djwDecode(input, outSize) {
    if (!outSize) throw bad();
    const bs = new Bits(input);
    const out = new Uint8Array(outSize);
    const groups = bs.bits(DJW_GROUP_BITS) + 1;
    const sector = groups > 1 ? (bs.bits(DJW_SECTORSZ_BITS) + 1) * DJW_SECTORSZ_MULT : outSize;
    const sectors = 1 + Math.floor((outSize - 1) / sector);
    // 코드 길이 디코더
    const nc = bs.bits(DJW_EXTRA_CODE_BITS) + DJW_EXTRA_12OFFSET;
    const clcl = new Array(DJW_TOTAL_CODES).fill(0);
    for (let i = 0; i < nc; i++) clcl[i] = bs.bits(DJW_CLCLEN_BITS);
    const cld = buildDecoder(DJW_TOTAL_CODES, DJW_MAX_CLCLEN, clcl);
    const clmtf = new Uint8Array(DJW_TOTAL_CODES); let ci = 0; clmtf[ci++] = 0;
    for (const v of ENC12BASIC) clmtf[ci++] = v; for (const v of ENC12EXTRA) clmtf[ci++] = v;
    const clen = new Uint8Array(AL * groups);
    dec12(bs, cld, clmtf, AL * groups, AL, clen);
    const dec = [];
    for (let g = 0; g < groups; g++) dec.push(buildDecoder(AL, DJW_MAX_CODELEN, clen.subarray(g * AL, (g + 1) * AL)));
    let sel = null;
    if (groups > 1) {
      const sclen = [], smtf = new Uint8Array(groups + 2);
      for (let g = 0; g < groups + 1; g++) { sclen.push(bs.bits(DJW_GBCLEN_BITS)); smtf[g] = g; }
      const sd = buildDecoder(groups + 1, DJW_MAX_GBCLEN, sclen);
      sel = new Uint8Array(sectors);
      dec12(bs, sd, smtf, sectors, 0, sel);
    }
    let o = 0;
    for (let c = 0; c < sectors; c++) {
      const d = dec[sel ? sel[c] : 0]; if (!d) throw bad();
      const n = Math.min(sector, outSize - o);
      for (let k = 0; k < n; k++) out[o++] = decSym(bs, d, AL);
    }
    if (bs.i !== input.length) throw bad();
    return out;
  }

  // LZMA: xdelta3는 데이터/명령/주소 구역마다 하나씩, 패치 전체에 걸쳐 이어지는 .xz 스트림을 씀
  // (구역마다 SYNC_FLUSH) → 구역 종류별로 해제기를 하나씩 유지하며 이어서 풀어야 함
  async function xzExports() {
    const lib = root["xz-decompress"];
    if (!lib) throw new PatchError("SECONDARY", "LZMA 해제 모듈을 불러오지 못했어요");
    const X = lib.XzReadableStream;
    if (!X._moduleInstance) await (X._moduleInstancePromise || (X._moduleInstancePromise = X._getModuleInstance()));
    return X._moduleInstance.exports;
  }
  class XzCtx {
    constructor(ex) {
      this.ex = ex; this.ptr = ex.create_context(); this.refresh();
      this.bufSize = this.m32[0]; this.inStart = this.m32[1] - this.ptr; this.outStart = this.m32[4] - this.ptr;
    }
    refresh() { if (!this.m8 || this.ex.memory.buffer !== this.m8.buffer) { this.m8 = new Uint8Array(this.ex.memory.buffer, this.ptr); this.m32 = new Uint32Array(this.ex.memory.buffer, this.ptr); } }
    needs() { return this.m32[2] === this.m32[3]; }
    decode(input, size) {
      const out = new Uint8Array(size); let n = 0, off = 0, lastFull = false, idle = 0;
      for (;;) {
        this.refresh();
        if (this.needs() && !lastFull) {
          if (off >= input.length) break;
          const k = Math.min(this.bufSize, input.length - off);
          this.m8.set(input.subarray(off, off + k), this.inStart); this.ex.supply_input(this.ptr, k); off += k;
        }
        const r = this.ex.get_next_output(this.ptr); this.refresh();
        if (r !== 0 && r !== 1) throw bad();
        const len = this.m32[5];
        if (n + len > size) throw bad();
        out.set(this.m8.subarray(this.outStart, this.outStart + len), n); n += len;
        lastFull = len === this.bufSize; this.m32[5] = 0;
        if (len === 0 && !this.needs()) { if (++idle > 3) throw bad(); } else idle = 0;
      }
      if (n !== size) throw bad();
      return out;
    }
    dispose() { try { this.ex.destroy_context(this.ptr); } catch (e) {} }
  }
  async function readSection(patch, p, len, compressed, secId, lz, which) {
    const sec = patch.subarray(p.i, p.i + len); p.i += len;
    if (sec.length !== len) throw bad();
    if (!compressed) return sec;
    const q = { i: 0 }; const size = vint(sec, q);
    if (secId === 1) return djwDecode(sec.subarray(q.i), size);
    if (secId === 2) {
      if (!lz[which]) lz[which] = new XzCtx(await xzExports());
      return lz[which].decode(sec.subarray(q.i), size);
    }
    throw new PatchError("SECONDARY", "지원하지 않는 압축 방식의 패치예요");
  }

  /**
   * 패치 적용
   * @param patch Uint8Array 패치 전체
   * @param srcSize 원본 크기
   * @param readSrc async (pos, len) => Uint8Array  원본의 일부
   * @param writeOut async (Uint8Array) => void     결과를 순서대로 받음
   * @param onProgress (0~1)
   */
  async function apply(patch, srcSize, readSrc, writeOut, onProgress) {
    if (patch[0] !== 0xD6 || patch[1] !== 0xC3 || patch[2] !== 0xC4) throw new PatchError("NOTVCDIFF", "xdelta 패치 파일이 아니에요");
    const p = { i: 4 };
    const hi = patch[p.i++];
    let secId = 0;
    if (hi & 1) { secId = patch[p.i++]; if (secId !== 1 && secId !== 2) throw new PatchError("SECONDARY", "이 패치는 지원하지 않는 압축 방식(" + (secId === 2 ? "LZMA" : secId === 16 ? "FGK" : secId) + ")으로 만들어졌어요"); }
    if (hi & 2) throw new PatchError("CODETABLE", "지원하지 않는 형식의 패치예요");
    let app = "";
    if (hi & 4) { const n = vint(patch, p); app = Array.from(patch.subarray(p.i, p.i + n), c => String.fromCharCode(c)).join(""); p.i += n; }
    let outPos = 0, lastYield = Date.now();
    const lz = {};
    try {
    const near = [0, 0, 0, 0], same = new Array(768);
    while (p.i < patch.length) {
      const wi = patch[p.i++];
      let sLen = 0, sPos = 0;
      if (wi & 1 && wi & 2) throw bad();
      if (wi & 3) { sLen = vint(patch, p); sPos = vint(patch, p); }
      if (wi & 2) throw new PatchError("TARGETMODE", "지원하지 않는 형식의 패치예요");
      const dlen = vint(patch, p); const dstart = p.i;
      const tLen = vint(patch, p);
      const di = patch[p.i++];
      const dataLen = vint(patch, p), instLen = vint(patch, p), addrLen = vint(patch, p);
      let ck = null;
      if (wi & 4) { ck = ((patch[p.i] << 24) | (patch[p.i + 1] << 16) | (patch[p.i + 2] << 8) | patch[p.i + 3]) >>> 0; p.i += 4; }
      if (di && !secId) throw bad();
      const D = await readSection(patch, p, dataLen, di & 1, secId, lz, "d");
      const I = await readSection(patch, p, instLen, di & 2, secId, lz, "i");
      const A = await readSection(patch, p, addrLen, di & 4, secId, lz, "a");
      if (p.i !== dstart + dlen) throw bad();
      if (sLen && sPos + sLen > srcSize) throw new PatchError("SOURCE", "원본 파일이 패치와 맞지 않아요 (크기가 달라요)");
      const S = sLen ? await readSrc(sPos, sLen) : null;
      const out = new Uint8Array(tLen);
      near.fill(0); same.fill(0); let ns = 0;
      let tp = 0, dp = 0;
      const ip = { i: 0 }, ap = { i: 0 };
      while (ip.i < I.length) {
        const e = T[I[ip.i++]];
        for (let h = 0; h < 6; h += 3) {
          const t = e[h]; if (!t) continue;
          let sz = e[h + 1]; if (!sz) sz = vint(I, ip);
          if (tp + sz > tLen) throw bad();
          if (t === ADD) {
            if (dp + sz > D.length) throw bad();
            out.set(D.subarray(dp, dp + sz), tp); dp += sz; tp += sz;
          } else if (t === RUN) {
            if (dp >= D.length) throw bad();
            out.fill(D[dp++], tp, tp + sz); tp += sz;
          } else {
            const m = e[h + 2], here = sLen + tp;
            let a;
            if (m === 0) a = vint(A, ap);
            else if (m === 1) a = here - vint(A, ap);
            else if (m < 6) a = near[m - 2] + vint(A, ap);
            else { const b = A[ap.i++]; if (b === undefined) throw bad(); a = same[(m - 6) * 256 + b]; }
            near[ns] = a; ns = (ns + 1) & 3; same[a % 768] = a;
            if (a < 0 || a >= here) throw bad();
            let n = sz;
            if (a < sLen) { const k = Math.min(n, sLen - a); out.set(S.subarray(a, a + k), tp); tp += k; n -= k; a = sLen; }
            if (n > 0) {
              const t0 = a - sLen;
              if (t0 + n <= tp) { out.copyWithin(tp, t0, t0 + n); tp += n; }
              else for (let j = 0; j < n; j++) out[tp++] = out[t0 + j];
            }
          }
        }
      }
      if (tp !== tLen) throw bad();
      if (ck !== null && adler32(out) !== ck) throw new PatchError("CHECKSUM", "원본 파일이 패치와 맞지 않아요 (다른 버전의 게임이에요)");
      await writeOut(out);
      outPos += tLen;
      if (onProgress) onProgress(p.i / patch.length);
      if (Date.now() - lastYield > 50) { await new Promise(r => setTimeout(r, 0)); lastYield = Date.now(); }
    }
    } finally { for (const k in lz) lz[k].dispose(); }
    // xdelta3 앱 헤더: 결과이름/압축/원본이름/압축
    const parts = app.split("/");
    return { size: outPos, appHeader: app, targetName: parts[0] || "", sourceName: parts[2] || "" };
  }

  // 패치 앞부분만 읽어 정보 확인 (원본/결과 파일 이름 등)
  function header(patch) {
    if (patch[0] !== 0xD6 || patch[1] !== 0xC3 || patch[2] !== 0xC4) throw new PatchError("NOTVCDIFF", "xdelta 패치 파일이 아니에요");
    const p = { i: 4 }; const hi = patch[p.i++]; let secId = 0, app = "";
    if (hi & 1) secId = patch[p.i++];
    if (hi & 4) { const n = vint(patch, p); app = Array.from(patch.subarray(p.i, p.i + n), c => String.fromCharCode(c)).join(""); }
    const parts = app.split("/");
    return { secId, appHeader: app, targetName: parts[0] || "", sourceName: parts[2] || "" };
  }
  root.VCDiff = { apply, header, PatchError, adler32 };
})(typeof window !== "undefined" ? window : globalThis);
