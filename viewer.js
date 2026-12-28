// CSV Viewer Pro: draws only the rows and columns on screen; csv-worker.js reads the file.
(() => {
  const ROW = 40, PAGE = 100, OVERSCAN = 8;
  const MAX_HEIGHT = 15000000; // Browsers cut off taller elements, so longer tables use a scaled scrollbar.
  const $ = (id) => document.getElementById(id);
  const scroller = $('tableWrapper'), canvas = $('canvas'), headRow = $('headRow'), body = $('rows');

  const worker = new Worker(URL.createObjectURL(new Blob([`(${csvWorker})()`], { type: 'text/javascript' })));
  let session = 0, view = 0, headers = [], widths = [], lefts = [0];
  let rowCount = 0, pages = new Map(), waiting = null, sized = false, sorting = null;
  let sort = { column: null, direction: null };
  // Row anchorRow is drawn at scroll position anchorTop. Both stay 0 unless the scrollbar is scaled.
  let anchorTop = 0, anchorRow = 0, lastTop = 0, settleTimer, frame = 0;

  /* ---------- opening a file ---------- */
  function openFile(file) {
    if (!/\.(csv|tsv|txt)$/i.test(file.name)) { message('Choose a .csv, .tsv or .txt file.'); return; }
    if (!file.size) { message('This file is empty.'); return; }
    reset();
    session++;
    $('emptyState').style.display = 'none';
    $('statsBar').style.display = 'flex';
    $('fileInfo').style.display = 'flex';
    $('fileInfo').textContent = '📄 ' + file.name;
    $('fileSize').textContent = fileSize(file.size);
    $('tableContainer').classList.add('visible');
    progress('Loading', 0);
    worker.postMessage({ type: 'open', session, file });
  }

  function reset() {
    view++;
    headers = []; widths = []; lefts = [0]; rowCount = 0; pages.clear(); waiting = null; sized = false; sorting = null;
    sort = { column: null, direction: null };
    anchorTop = anchorRow = lastTop = 0;
    headRow.innerHTML = body.innerHTML = '';
    canvas.style.width = canvas.style.height = '';
    scroller.scrollTo(0, 0);
    $('rowCount').textContent = $('colCount').textContent = '0';
    progress();
  }

  function clearData() {
    reset();
    session++;
    $('emptyState').style.display = 'flex';
    $('statsBar').style.display = 'none';
    $('fileInfo').style.display = 'none';
    $('tableContainer').classList.remove('visible');
  }

  worker.onmessage = ({ data }) => {
    if (data.session !== session) return;
    if (data.type === 'progress' || data.type === 'indexed') {
      const complete = data.type === 'indexed';
      if (!headers.length) worker.postMessage({ type: 'header', session });
      setRowCount(data.rows);
      if (complete) { if (sorting) progress('Sorting', 0); else progress(); } else progress('Loading', data.done);
      if (complete && !data.rows && !headers.length) $('rowCount').textContent = '0';
    } else if (data.type === 'header') {
      if (headers.length || !data.header.length) return;
      headers = data.header;
      $('colCount').textContent = headers.length.toLocaleString();
      setWidths(headers.map(headingChars));
      draw();
    } else if (data.type === 'rows') {
      waiting = null;
      if (data.view === view) {
        pages.set(data.from / PAGE, data.rows);
        trimPages();
        if (!sized && headers.length && data.rows.length) sizeColumns(data.rows);
      }
      draw();
    } else if (data.type === 'sorting') progress('Sorting', data.done);
    else if (data.type === 'sorted') {
      sorting = null;
      view++;
      pages.clear();
      waiting = null;
      progress();
      draw();
    } else if (data.type === 'error') {
      progress();
      waiting = null;
      message(data.message === 'moved' ? 'The file can no longer be read. It was probably moved or changed. Open it again.' : 'The file could not be read: ' + data.message);
    }
  };
  worker.onerror = (e) => message('The file could not be read: ' + (e.message || 'out of memory'));

  /* ---------- sizes ---------- */
  function setRowCount(n) {
    if (n === rowCount) return;
    // The last loaded page may have been incomplete.
    pages.delete(Math.floor(rowCount / PAGE));
    const top = topRow();
    rowCount = n;
    $('rowCount').textContent = n.toLocaleString();
    canvas.style.height = ROW + Math.min(MAX_HEIGHT, n * ROW) + 'px';
    if (scaled()) settle(top);
    draw();
  }

  /** Room for the name, the sort arrow and, in the first column, the "pinned" badge. */
  const headingChars = (h, i) => h.length * 1.1 + (i ? 3 : 11);
  function setWidths(chars) {
    widths = chars.map((c) => Math.round(Math.min(420, Math.max(90, c * 7.9 + 48))));
    layout();
  }
  function sizeColumns(rows) {
    sized = true;
    const chars = headers.map((h, i) => Math.max(headingChars(h, i), ...rows.slice(0, PAGE).map((r) => (r[i] || '').length)));
    setWidths(chars);
  }
  function layout() {
    lefts = [0];
    for (const w of widths) lefts.push(lefts[lefts.length - 1] + w);
    canvas.style.width = lefts[lefts.length - 1] + 'px';
  }

  function trimPages() {
    const keep = Math.max(6, Math.floor(600000 / (PAGE * Math.max(1, headers.length))));
    while (pages.size > keep) pages.delete(pages.keys().next().value);
  }

  /* ---------- scrolling ---------- */
  const scaled = () => rowCount * ROW > MAX_HEIGHT;
  const viewRows = () => Math.max(1, (scroller.clientHeight - ROW) / ROW);
  const lastTopRow = () => Math.max(0, rowCount - viewRows());
  const maxScroll = () => Math.max(1, scroller.scrollHeight - scroller.clientHeight);
  const topRow = () => (scaled() ? Math.min(lastTopRow(), Math.max(0, anchorRow + (scroller.scrollTop - anchorTop) / ROW)) : scroller.scrollTop / ROW);

  /** Puts the scaled scrollbar where it belongs for the row on top, without moving the rows on screen. */
  function settle(row) {
    anchorRow = row;
    scroller.scrollTop = (row / Math.max(1, lastTopRow())) * maxScroll();
    anchorTop = lastTop = scroller.scrollTop;
    draw();
  }

  scroller.addEventListener('scroll', () => {
    const now = scroller.scrollTop;
    if (scaled() && now !== lastTop) {
      if (Math.abs(now - lastTop) > scroller.clientHeight * 3) {
        // The scrollbar was dragged: jump to the matching part of the file.
        anchorTop = now;
        anchorRow = (now / maxScroll()) * lastTopRow();
      } else {
        const row = anchorRow + (now - anchorTop) / ROW;
        if (row < 0 || row > lastTopRow()) { anchorTop = now; anchorRow = row < 0 ? 0 : lastTopRow(); }
      }
      clearTimeout(settleTimer);
      settleTimer = setTimeout(() => { if (scaled()) settle(topRow()); }, 200);
    } else if (!scaled()) anchorTop = anchorRow = 0;
    lastTop = now;
    draw();
  }, { passive: true });
  new ResizeObserver(() => draw()).observe(scroller);

  /* ---------- drawing ---------- */
  function draw() {
    if (!frame) frame = requestAnimationFrame(() => { frame = 0; render(); });
  }
  const escapeHTML = (s) => s.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);

  function visibleColumns() {
    const from = scroller.scrollLeft, to = from + scroller.clientWidth;
    let a = 1;
    while (a < headers.length && lefts[a + 1] < from) a++;
    let b = a;
    while (b < headers.length && lefts[b] < to) b++;
    return [Math.max(1, a - 1), Math.min(headers.length, b + 1)];
  }

  function render() {
    if (!headers.length) return;
    const [ca, cb] = visibleColumns();
    const gap = `<div class="gap" style="width:${lefts[ca] - lefts[1]}px"></div>`;
    const heading = (i) => {
      const dir = sort.column === i ? sort.direction : null;
      return `<div class="th ${dir ? 'sorted-' + dir : 'sortable'}" role="columnheader" tabindex="0" data-c="${i}" title="${escapeHTML(headers[i])}" style="width:${widths[i]}px"><span class="label">${escapeHTML(headers[i])}</span>${i ? '' : '<span class="frozen-badge">pinned</span>'}<span class="grip" data-grip="${i}"></span></div>`;
    };
    let head = heading(0) + gap;
    for (let i = ca; i < cb; i++) head += heading(i);
    if (head !== headRow.dataset.html) { headRow.innerHTML = head; headRow.dataset.html = head; }

    const top = topRow();
    const a = Math.max(0, Math.floor(top) - OVERSCAN);
    const b = Math.min(rowCount, Math.ceil(top + viewRows()) + OVERSCAN);
    let html = '', missing = -1;
    for (let r = a; r < b; r++) {
      const row = pages.get(Math.floor(r / PAGE))?.[r % PAGE];
      const y = ROW + anchorTop + (r - anchorRow) * ROW;
      if (!row) {
        if (missing < 0 || (missing < Math.floor(top) && r <= Math.floor(top + viewRows()))) missing = r;
        html += `<div class="tr${r & 1 ? ' even' : ''} loading" style="transform:translateY(${y}px)"><div class="td"></div></div>`;
        continue;
      }
      const cell = (i) => {
        const v = row[i] ?? '';
        const short = v.length > 300 ? v.slice(0, 300) + '…' : v;
        return `<div class="td" data-r="${r}" data-c="${i}"${v.length * 7.9 + 48 > widths[i] ? ` title="${escapeHTML(short)}"` : ''} style="width:${widths[i]}px">${escapeHTML(short)}</div>`;
      };
      html += `<div class="tr${r & 1 ? ' even' : ''}" role="row" aria-rowindex="${r + 2}" style="transform:translateY(${y}px)">${cell(0)}${gap}`;
      for (let i = ca; i < cb; i++) html += cell(i);
      html += '</div>';
    }
    body.innerHTML = html;

    // One request at a time, always for what is on screen now. Fast scrolling never builds a queue.
    if (missing >= 0 && !waiting) {
      const from = Math.floor(missing / PAGE) * PAGE;
      waiting = { from };
      worker.postMessage({ type: 'rows', session, view, from, to: from + PAGE });
    }
  }

  /* ---------- sorting, copying, column width ---------- */
  function sortColumn(column) {
    if (sort.column !== column) sort = { column, direction: 'asc' };
    else if (sort.direction === 'asc') sort.direction = 'desc';
    else sort = { column: null, direction: null };
    sorting = sort.direction ? true : null;
    if (sorting && $('progress').hidden) progress('Sorting', 0);
    worker.postMessage({ type: 'sort', ...sort });
    draw();
  }

  headRow.addEventListener('click', (e) => {
    if (e.target.dataset.grip) return;
    const th = e.target.closest('.th');
    if (th) sortColumn(+th.dataset.c);
  });
  headRow.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    e.preventDefault();
    const column = +e.target.dataset.c;
    sortColumn(column);
    requestAnimationFrame(() => headRow.querySelector(`[data-c="${column}"]`)?.focus());
  });
  headRow.addEventListener('pointerdown', (e) => {
    const i = e.target.dataset.grip;
    if (i === undefined) return;
    e.preventDefault();
    const x = e.clientX, w = widths[i];
    const move = (m) => { widths[i] = Math.max(60, w + m.clientX - x); layout(); draw(); };
    const up = () => { window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', up); };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  });

  body.addEventListener('click', (e) => {
    const td = e.target.closest('[data-r]');
    if (!td) return;
    const value = pages.get(Math.floor(td.dataset.r / PAGE))?.[td.dataset.r % PAGE]?.[td.dataset.c];
    if (value !== undefined) navigator.clipboard.writeText(value).then(() => message('✓ Copied to clipboard'), () => message('Copying is blocked in this browser.'));
  });

  /* ---------- small things ---------- */
  function progress(label, done) {
    $('progress').hidden = !label;
    if (!label) return;
    $('progressBar').style.width = Math.round(done * 100) + '%';
    $('progressText').textContent = `${label} ${Math.floor(done * 100)} %`;
  }
  function fileSize(bytes) {
    const units = ['KB', 'MB', 'GB'];
    let v = bytes / 1024, u = 0;
    while (v >= 1024 && u < 2) { v /= 1024; u++; }
    return `${v.toFixed(1)} ${units[u]}`;
  }
  let messageTimer;
  function message(text) {
    const n = $('copyNotification');
    n.textContent = text;
    n.classList.add('show');
    clearTimeout(messageTimer);
    messageTimer = setTimeout(() => n.classList.remove('show'), text.startsWith('✓') ? 2000 : 7000);
  }
  function applyToggles() {
    scroller.classList.toggle('no-sticky-header', !$('toggleHeader').checked);
    scroller.classList.toggle('no-frozen-col', !$('toggleColumn').checked);
  }

  $('fileInput').addEventListener('change', (e) => {
    const [file] = e.target.files;
    e.target.value = ''; // Lets the same file be opened again after it changed.
    if (file) openFile(file);
  });
  for (const id of ['dropZone', 'importButton']) $(id).addEventListener('click', () => $('fileInput').click());
  $('clearButton').addEventListener('click', clearData);
  $('toggleHeader').addEventListener('change', applyToggles);
  $('toggleColumn').addEventListener('change', applyToggles);
  let dragDepth = 0;
  addEventListener('dragenter', (e) => { e.preventDefault(); dragDepth++; $('dropZone').classList.add('drag-over'); });
  addEventListener('dragleave', () => { if (--dragDepth <= 0) { dragDepth = 0; $('dropZone').classList.remove('drag-over'); } });
  addEventListener('dragover', (e) => e.preventDefault());
  addEventListener('drop', (e) => {
    e.preventDefault();
    dragDepth = 0;
    $('dropZone').classList.remove('drag-over');
    if (e.dataTransfer.files[0]) openFile(e.dataTransfer.files[0]);
  });

  // Installed app: "Open with > CSV Viewer Pro" hands the file over here.
  window.launchQueue?.setConsumer(async ({ files }) => { if (files?.[0]) openFile(await files[0].getFile()); });
  if ('serviceWorker' in navigator && location.protocol === 'https:') navigator.serviceWorker.register('service-worker.js');
})();
