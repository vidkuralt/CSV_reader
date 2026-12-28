// Reads a CSV file of any size without loading it into memory.
//
// The worker walks through the file once and remembers only where each row starts (12 bytes per row).
// Rows are read from disk when the table asks for them. Sorting reads one column and produces a row order.
//
// The code is wrapped in a function so that viewer.js can start it from a Blob. That keeps the page
// working when csv-viewer.html is opened straight from disk, where browsers refuse worker files.
function csvWorker() {
  const CHUNK = 8 * 1024 * 1024;
  const BLOCK = 1 << 20;
  const QUOTE = 34, LF = 10, CR = 13;
  const MAX_QUOTED = 4 * 1024 * 1024;
  const MAX_DISTINCT = 300000;
  const MISSING = /^(na|n\/a|nan|null|none|-|\?)$/i;

  let file, delim, newline, decoder, session = 0;
  let starts = [], lengths = [], total = 0;
  let order = null, indexed = null, sortRun = 0;

  const send = (type, data) => self.postMessage({ type, session, ...data });
  const read = async (from, to) => new Uint8Array(await file.slice(from, to).arrayBuffer());
  const rowStart = (i) => starts[i >>> 20][i & (BLOCK - 1)];
  const rowLength = (i) => lengths[i >>> 20][i & (BLOCK - 1)];

  function addRow(start, length) {
    const b = total >>> 20;
    if (b === starts.length) { starts.push(new Float64Array(BLOCK)); lengths.push(new Uint32Array(BLOCK)); }
    starts[b][total & (BLOCK - 1)] = start;
    lengths[b][total & (BLOCK - 1)] = length;
    total++;
  }

  /* ---------- opening ---------- */

  /** Picks the separator that splits the first lines most consistently. */
  function detectDelimiter(text, eol) {
    const lines = [];
    let quoted = false, line = '';
    for (const ch of text) {
      if (ch === '"') quoted = !quoted;
      if (ch === eol && !quoted) { if (line.trim()) lines.push(line); line = ''; if (lines.length === 50) break; } else if (!quoted && ch !== '"') line += ch;
    }
    if (lines.length < 50 && line.trim()) lines.push(line);
    let best = ',', bestScore = 0;
    for (const d of [',', ';', '\t', '|']) {
      const counts = lines.map((l) => l.split(d).length - 1);
      const first = counts[0] || 0;
      if (!first) continue;
      const score = (counts.filter((c) => c === first).length / counts.length) * 1000 + Math.min(first, 100);
      if (score > bestScore) { bestScore = score; best = d; }
    }
    return best;
  }

  async function open(source) {
    file = source;
    starts = []; lengths = []; total = 0; order = null;
    let head = await read(0, 1024 * 1024);
    let offset = 0;

    if ((head[0] === 0xff && head[1] === 0xfe) || (head[0] === 0xfe && head[1] === 0xff)) {
      // UTF-16 (Excel "Unicode text"): convert once, then treat it like any other file.
      const label = head[0] === 0xff ? 'utf-16le' : 'utf-16be';
      file = await new Response(file.stream().pipeThrough(new TextDecoderStream(label)).pipeThrough(new TextEncoderStream())).blob();
      head = await read(0, 1024 * 1024);
    } else if (head[0] === 0xef && head[1] === 0xbb && head[2] === 0xbf) offset = 3;

    let encoding = 'utf-8';
    try {
      // The sample may end in the middle of a character, so leave its last bytes out.
      new TextDecoder('utf-8', { fatal: true }).decode(head.subarray(0, trimPartial(head)));
    } catch { encoding = 'windows-1250'; }
    decoder = new TextDecoder(encoding);

    const sample = decoder.decode(head.subarray(offset));
    newline = sample.includes('\n') || !sample.includes('\r') ? LF : CR;
    const eol = String.fromCharCode(newline);
    const hint = /^sep=(.)\r?\n/i.exec(sample);
    if (hint) offset += hint[0].length;
    delim = (hint ? hint[1] : detectDelimiter(sample.slice(0, 200000), eol)).charCodeAt(0);
    return offset;
  }

  function trimPartial(bytes) {
    if (bytes.length < 1024 * 1024) return bytes.length;
    let i = bytes.length;
    while (i > 0 && (bytes[i - 1] & 0xc0) === 0x80) i--;
    return i - 1;
  }

  /* ---------- indexing ---------- */

  async function index(from, run) {
    const size = file.size;
    let pos = from, rowAt = from, state = 0, fieldStart = true, filled = false, quoteAt = 0, ignoreQuoteAt = -1;
    let lastReport = 0, chunk = 256 * 1024;
    // state: 0 outside quotes, 1 inside quotes, 2 a quote inside quotes (either closing or escaped)
    while (pos < size) {
      const buf = await read(pos, Math.min(size, pos + chunk));
      if (run !== session) return;
      if (!buf.length) break;
      let rewind = -1;
      for (let i = 0; i < buf.length; i++) {
        const c = buf[i];
        if (state === 1) {
          if (c === QUOTE) state = 2; else filled = true;
          continue;
        }
        if (state === 2) {
          if (c === QUOTE) { state = 1; filled = true; continue; }
          state = 0; fieldStart = false;
        }
        if (c === newline) {
          const end = pos + i;
          if (filled) addRow(rowAt, end - rowAt);
          rowAt = end + 1; filled = false; fieldStart = true;
        } else if (c === delim) fieldStart = true;
        else if (c === QUOTE && fieldStart && pos + i !== ignoreQuoteAt) { state = 1; quoteAt = pos + i; }
        else { if (c !== CR) { filled = true; fieldStart = false; } }
      }
      pos += buf.length;
      if (state === 1 && (pos - quoteAt > MAX_QUOTED || pos >= size)) rewind = quoteAt;
      if (rewind >= 0) {
        // A quote that never closes would swallow the rest of the file. Treat it as an ordinary character.
        ignoreQuoteAt = rewind; pos = rewind; state = 0; fieldStart = true;
      }
      const now = Date.now();
      if (now - lastReport > 120) { lastReport = now; send('progress', { rows: Math.max(0, total - 1), done: pos / size }); }
      chunk = CHUNK;
    }
    if (filled) addRow(rowAt, size - rowAt);
    if (run === session) send('indexed', { rows: Math.max(0, total - 1) });
  }

  /* ---------- reading rows ---------- */

  function parseRow(text) {
    const d = String.fromCharCode(delim);
    if (text.endsWith('\r')) text = text.slice(0, -1);
    if (!text.includes('"')) return text.split(d);
    const out = [];
    let i = 0;
    for (;;) {
      if (text[i] === '"') {
        let value = '', j = i + 1;
        for (;;) {
          const q = text.indexOf('"', j);
          if (q < 0) { value = null; break; }
          value += text.slice(j, q);
          if (text[q + 1] === '"') { value += '"'; j = q + 2; } else { j = q + 1; break; }
        }
        if (value !== null) {
          const next = text.indexOf(d, j);
          out.push(value + text.slice(j, next < 0 ? text.length : next));
          if (next < 0) return out;
          i = next + 1;
          continue;
        }
      }
      const next = text.indexOf(d, i);
      out.push(text.slice(i, next < 0 ? text.length : next));
      if (next < 0) return out;
      i = next + 1;
    }
  }

  /** Rows by file position. Neighbouring rows are fetched with one read. */
  async function fetchRows(ids) {
    const sorted = ids.map((id, at) => ({ id, at })).sort((a, b) => a.id - b.id);
    const out = new Array(ids.length);
    const jobs = [];
    for (let i = 0; i < sorted.length;) {
      let j = i;
      const from = rowStart(sorted[i].id);
      let to = from + rowLength(sorted[i].id);
      while (j + 1 < sorted.length && rowStart(sorted[j + 1].id) - to < 32768) { j++; to = rowStart(sorted[j].id) + rowLength(sorted[j].id); }
      const group = sorted.slice(i, j + 1);
      jobs.push(read(from, to).then((buf) => {
        for (const { id, at } of group) {
          const s = rowStart(id) - from;
          out[at] = parseRow(decoder.decode(buf.subarray(s, s + rowLength(id))));
        }
      }));
      i = j + 1;
    }
    await Promise.all(jobs);
    return out;
  }

  /* ---------- sorting ---------- */

  let fs = 0, fe = 0, fq = false;
  /** Finds one field inside a row; the result is left in fs, fe and fq (quoted). */
  function locate(b, s, e, col) {
    let c = 0, i = s;
    for (;;) {
      const start = i;
      let quoted = false;
      if (b[i] === QUOTE && i < e) {
        let j = i + 1;
        while (j < e) { if (b[j] === QUOTE) { if (b[j + 1] === QUOTE && j + 1 < e) j += 2; else break; } else j++; }
        if (j < e) { quoted = true; i = j + 1; }
      }
      while (i < e && b[i] !== delim) i++;
      if (c === col) { fs = start; fe = i; fq = quoted; return; }
      if (i >= e) { fs = fe = e; fq = false; return; }
      c++; i++;
    }
  }

  const POW = Array.from({ length: 23 }, (_, i) => 10 ** i);
  /** Number from bytes; NaN when the field is not a plain number. */
  function toNumber(b, s, e) {
    while (s < e && b[s] === 32) s++;
    while (e > s && (b[e - 1] === 32 || b[e - 1] === CR)) e--;
    if (s === e) return NaN;
    const from = s;
    let neg = false, m = 0, digits = 0, frac = 0, dot = false;
    if (b[s] === 45 || b[s] === 43) neg = b[s++] === 45;
    for (; s < e; s++) {
      const c = b[s];
      if (c >= 48 && c <= 57) { m = m * 10 + c - 48; if (m) digits++; if (dot) frac++; if (digits > 15 || frac > 22) return slowNumber(b, from, e); }
      else if (!dot && (c === 46 || (c === 44 && delim !== 44))) dot = true;
      else return slowNumber(b, from, e);
    }
    if (e - from - (dot ? 1 : 0) - (b[from] === 45 || b[from] === 43 ? 1 : 0) < 1) return NaN;
    m /= POW[frac];
    return neg ? -m : m;
  }
  function slowNumber(b, s, e) {
    if (e - s > 60) return NaN;
    let t = '';
    for (; s < e; s++) t += String.fromCharCode(b[s]);
    if (delim !== 44) t = t.replace(',', '.');
    return /^[+-]?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?$/i.test(t) ? Number(t) : NaN;
  }

  /** Calls visit(row, bytes) for every data row, reading the file in large steps. */
  async function scanColumn(col, run, visit) {
    let i = 1, last = 0;
    while (i < total) {
      const from = rowStart(i);
      let j = i;
      while (j + 1 < total && rowStart(j + 1) + rowLength(j + 1) - from < CHUNK) j++;
      const buf = await read(from, rowStart(j) + rowLength(j));
      if (run !== sortRun) return false;
      for (; i <= j; i++) {
        const s = rowStart(i) - from;
        let e = s + rowLength(i);
        if (e > s && buf[e - 1] === CR) e--;
        locate(buf, s, e, col);
        if (visit(i - 1, buf) === false) return 'stop';
      }
      if (Date.now() - last > 120) { last = Date.now(); send('sorting', { done: i / total }); }
    }
    return true;
  }

  const fieldText = (b) => (fq ? parseRow(decoder.decode(b.subarray(fs, fe)))[0] : decoder.decode(b.subarray(fs, fe)));

  /** Stable radix sort of 64-bit floats. Returns positions in ascending order. */
  function radixOrder(keys, ids) {
    const n = ids.length;
    const words = new Uint32Array(keys.buffer);
    for (let i = 0; i < words.length; i += 2) {
      if (words[i + 1] >>> 31) { words[i] = ~words[i]; words[i + 1] = ~words[i + 1]; } else words[i + 1] ^= 0x80000000;
    }
    const digits = new Uint16Array(keys.buffer);
    let from = ids, to = new Uint32Array(n);
    for (let p = 0; p < 4; p++) {
      const count = new Uint32Array(65537);
      for (let i = 0; i < n; i++) count[digits[from[i] * 4 + p] + 1]++;
      if (n && count[digits[from[0] * 4 + p] + 1] === n) continue;
      for (let i = 0; i < 65536; i++) count[i + 1] += count[i];
      for (let i = 0; i < n; i++) { const id = from[i]; to[count[digits[id * 4 + p]]++] = id; }
      [from, to] = [to, from];
    }
    return from;
  }

  /**
   * Sorts a text column in which almost every value is different (IDs, SMILES). Millions of strings would
   * not fit in memory, so the first 64 bytes of each value are packed into plain buffers and compared there.
   * Order: letter by letter, ignoring case of a-z.
   */
  async function sortDistinct(col, run, direction) {
    const n = total - 1, KEY = 64, SIZE = 1 << 26;
    const blocks = [];
    const at = new Float64Array(n), size = new Uint8Array(n);
    let block = null, used = SIZE, filled = 0, empty = 0;
    const present = new Uint32Array(n), missing = new Uint32Array(n);
    const done = await scanColumn(col, run, (row, b) => {
      let s = fs, e = fe;
      if (fq) { s++; e--; }
      while (s < e && b[s] === 32) s++;
      if (s >= e) { missing[empty++] = row; return true; }
      if (used + KEY > SIZE) { block = new Uint8Array(SIZE); blocks.push(block); used = 0; }
      const len = Math.min(KEY, e - s);
      at[row] = (blocks.length - 1) * SIZE + used;
      size[row] = len;
      for (let i = 0; i < len; i++) { const c = b[s + i]; block[used++] = c >= 65 && c <= 90 ? c + 32 : c; }
      present[filled++] = row;
      return true;
    });
    if (!done) return null;

    /** Six bytes from the given depth as one whole number, which a float holds exactly. */
    const piece = (row, depth) => {
      const p = at[row], b = blocks[Math.floor(p / SIZE)], o = p % SIZE, len = size[row];
      let v = 0;
      for (let i = depth; i < depth + 6; i++) v = v * 256 + (i < len ? b[o + i] : 0);
      return v;
    };
    const compareFrom = (depth) => (x, y) => {
      for (let d = depth; d < KEY; d += 6) { const a = piece(x, d), b = piece(y, d); if (a !== b) return a - b; if (!a) return 0; }
      return 0;
    };
    // Sort by the first piece, then sort every group of equal pieces by the next one.
    const rows = present.subarray(0, filled);
    const work = [[0, filled, 0]];
    while (work.length) {
      const [from, to, depth] = work.pop();
      const part = rows.subarray(from, to);
      if (part.length < 3000) { part.sort(compareFrom(depth)); continue; }
      const keys = new Float64Array(part.length), ids = new Uint32Array(part.length);
      for (let i = 0; i < part.length; i++) { keys[i] = piece(part[i], depth); ids[i] = i; }
      const sorted = radixOrder(keys, ids);
      const moved = new Uint32Array(part.length);
      for (let i = 0; i < moved.length; i++) moved[i] = part[sorted[i]];
      part.set(moved);
      if (depth + 6 >= KEY) continue;
      const words = new Uint32Array(keys.buffer);
      const same = (x, y) => words[x * 2] === words[y * 2] && words[x * 2 + 1] === words[y * 2 + 1];
      for (let i = 0; i < sorted.length;) {
        let j = i + 1;
        while (j < sorted.length && same(sorted[i], sorted[j])) j++;
        if (j - i > 1) work.push([from + i, from + j, depth + 6]);
        i = j;
      }
    }
    if (direction === 'desc') rows.reverse();
    const out = new Uint32Array(n);
    out.set(rows);
    out.set(missing.subarray(0, empty), filled);
    return out;
  }

  async function sort(col, direction) {
    const run = ++sortRun;
    if (!direction) { order = null; return send('sorted', { ok: true }); }
    await indexed;
    if (run !== sortRun) return;
    const n = Math.max(0, total - 1);
    const sign = direction === 'desc' ? -1 : 1;
    let keys = new Float64Array(n);
    const missing = [];

    // First try the column as numbers. The first real text value switches to text sorting.
    let state = await scanColumn(col, run, (row, b) => {
      const v = fq ? toNumber(b, fs + 1, fe - 1) : toNumber(b, fs, fe);
      if (v === v) { keys[row] = v * sign + 0; return true; }
      const text = fieldText(b).trim();
      if (text === '' || MISSING.test(text)) { missing.push(row); return true; }
      return false;
    });
    if (!state) return;

    if (state === 'stop') {
      missing.length = 0;
      const seen = new Map(), values = [];
      state = await scanColumn(col, run, (row, b) => {
        const text = fieldText(b).slice(0, 256);
        if (text.trim() === '') { missing.push(row); return true; }
        let id = seen.get(text);
        if (id === undefined && values.length === MAX_DISTINCT) return false;
        if (id === undefined) { id = values.length; seen.set(text, id); values.push(text); }
        keys[row] = id;
        return true;
      });
      if (!state) return;
      seen.clear();
      if (state === 'stop') {
        keys = null;
        const sorted = await sortDistinct(col, run, direction);
        if (sorted) { order = sorted; send('sorted', { ok: true }); }
        return;
      }
      const rank = new Float64Array(values.length);
      const byRank = Array.from(values.keys());
      const { compare } = new Intl.Collator(undefined, { numeric: true });
      byRank.sort((x, y) => compare(values[x], values[y]));
      byRank.forEach((id, r) => { rank[id] = r * sign + 0; });
      for (let i = 0; i < n; i++) keys[i] = rank[keys[i]];
    }

    // Empty values go last in both directions.
    const ids = new Uint32Array(n - missing.length);
    for (let i = 0, k = 0, m = 0; i < n; i++) { if (missing[m] === i) m++; else ids[k++] = i; }
    const sortedIds = radixOrder(keys, ids);
    keys = null;
    if (run !== sortRun) return;
    order = new Uint32Array(n);
    order.set(sortedIds);
    order.set(missing, sortedIds.length);
    send('sorted', { ok: true });
  }

  /* ---------- messages ---------- */

  const failed = (err) => send('error', { message: err?.name === 'NotReadableError' || err?.name === 'NotFoundError' ? 'moved' : String(err?.message || err) });

  self.onmessage = async ({ data }) => {
    try {
      if (data.type === 'open') {
        session = data.session;
        sortRun++;
        const run = session;
        const from = await open(data.file);
        if (run !== session) return;
        send('opened', { size: data.file.size });
        indexed = index(from, run);
        await indexed;
      } else if (data.type === 'rows') {
        // from/to are positions in the current order; the header row is not counted.
        const last = Math.min(data.to, total - 1);
        const ids = [];
        for (let i = data.from; i < last; i++) ids.push((order ? order[i] : i) + 1);
        const rows = await fetchRows(ids);
        send('rows', { session: data.session, view: data.view, from: data.from, rows });
      } else if (data.type === 'header') {
        const [header] = total ? await fetchRows([0]) : [[]];
        send('header', { session: data.session, header });
      } else if (data.type === 'sort') await sort(data.column, data.direction);
    } catch (err) { failed(err); }
  };
}
