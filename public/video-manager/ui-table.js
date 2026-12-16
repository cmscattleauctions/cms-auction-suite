/* =============================================================
 * CMS Video Manager — Table view
 * -------------------------------------------------------------
 * Dense operational table — target ~32-34px rows so dozens of
 * records are scannable without scrolling. Ready/On Hold and
 * Created use different column sets because the workflow differs:
 * Ready/Hold cares about "is this record usable yet" (Status/
 * Issue); Created cares about "what's published and where it's
 * been used" (Source/Usage/Published). Cattle attributes (sex,
 * sire, dam, weight, month) are collapsed into one summary line —
 * editing them happens in the drawer, not per-cell here (see
 * ui-drawer.js's Cattle Information section).
 * ============================================================= */

import { escapeHtml, formatDateShort, formatDuration, cattleSummaryTwoLine, cleanYoutubeUrl, claimColorClass } from './format.js';
import { showToast, copyToClipboard } from './toast.js';
import { handleIdEntryLoop } from './ui-modals.js';
import { openCompareModal } from './ui-compare.js';
import * as StorageData from './storage-data.js';

let addRowOpen = false;
const compareSelection = new Map(); // id -> record snapshot, so the compare bar/modal work across tabs

// Set while the user has an unsaved keystroke in flight in this table
// (the quick add-row input, or an inline cell edit like the YouTube
// link field) — refresh() does a full container.innerHTML replace,
// which would silently destroy whatever they'd typed. Now that video
// loading is live-synced (repository.js's onSnapshot subscription),
// a refresh can be triggered by ANY other user's action at ANY time,
// not just this tab's own — see isTableEditActive()'s use in app.js.
let editingActive = false;
export function isTableEditActive() { return editingActive || addRowOpen; }

export function renderTable(container, records, ctx) {
  const isCreated = ctx.state.statusTab === 'created';
  const showWorkingOn = ctx.state.statusTab === 'ready';
  // No dedicated Open/action column — the row itself opens the drawer.
  // Paired with a class so narrow-viewport CSS can hide the same column
  // in both <th> and <td> — Video/Status stay put as the two columns
  // that answer "which video, is it usable"; the rest are detail.
  const lead = [['', 'vm-col-check'], ['Video ID', 'vm-col-videoid'], ['Consignor', 'vm-col-consignor'], ['Cattle', 'vm-col-cattle'], ['Clips', 'vm-col-clips']];
  const headCells = isCreated
    ? [...lead, ['Usage', 'vm-col-usage'], ['Published', 'vm-col-published'], ['Added', 'vm-col-added']]
    : showWorkingOn
      ? [...lead, ['Status', 'vm-col-status'], ['Working On', 'vm-col-workingon'], ['Added', 'vm-col-added']]
      : [...lead, ['Status', 'vm-col-status'], ['Added', 'vm-col-added']];
  const colspan = headCells.length;

  container.innerHTML = `
    <div class="vm-table-wrap">
      <table class="vm-table">
        <thead><tr>${headCells.map(([label, cls]) => `<th class="${cls}">${label}</th>`).join('')}</tr></thead>
        <tbody id="vm-table-body"></tbody>
      </table>
    </div>
  `;

  const tbody = container.querySelector('#vm-table-body');
  tbody.innerHTML = records.map(r => (isCreated ? createdRowHtml(r, ctx) : readyRowHtml(r, ctx, showWorkingOn))).join('') + addRowHtml(colspan);

  wireRows(tbody, ctx);
  wireAddRow(tbody, ctx);
  paintCompareBar(ctx);
}

/* =============================================================
 * Compare mode — a checkbox on every row feeds a small floating
 * bar; picking 2–4 videos opens a side-by-side/stacked/grid
 * comparison so staff can decide which one to actually use.
 * ============================================================= */
function compareCheckboxCell(r) {
  return `<input type="checkbox" class="vm-compare-check" data-compare="${escapeHtml(r.id)}" ${compareSelection.has(r.id) ? 'checked' : ''} title="Select to compare" />`;
}

function paintCompareBar(ctx) {
  let bar = document.getElementById('vm-compare-bar');
  if (!bar) {
    bar = document.createElement('div');
    bar.id = 'vm-compare-bar';
    bar.className = 'vm-compare-bar';
    document.body.appendChild(bar);
  }
  if (compareSelection.size < 2) { bar.hidden = true; return; }
  bar.hidden = false;
  bar.innerHTML = `
    <span class="vm-compare-bar-count">${compareSelection.size} selected</span>
    <button class="btn btn-primary btn-sm" id="vm-compare-go" type="button">Compare</button>
    <button class="btn btn-ghost btn-sm" id="vm-compare-clear" type="button">Clear</button>
  `;
  bar.querySelector('#vm-compare-go').addEventListener('click', () => {
    openCompareModal([...compareSelection.values()], ctx);
  });
  bar.querySelector('#vm-compare-clear').addEventListener('click', () => {
    compareSelection.clear();
    ctx.refresh();
  });
}

/* =============================================================
 * Shared cell pieces
 * ============================================================= */

/* =============================================================
 * Exception highlighting — restrained: a small dot + tooltip on the
 * Video ID cell and a thin left-edge accent on the row, nothing
 * heavier. Healthy rows stay completely plain. `context` narrows
 * which flags surface as a dot on Ready/Hold rows, since the Status
 * column there already communicates "no clips"/"upload incomplete".
 * ============================================================= */
function rowExceptions(r, context) {
  const flags = [];
  if (r.isDuplicateId) flags.push({ label: 'Duplicate Video ID', severity: 'bad' });
  if (r.needsReview) flags.push({ label: 'Needs Review', severity: 'warn' });
  if (r.videoFormat === 'needs-redo') flags.push({ label: 'Needs Redo', severity: 'bad' });
  if (context === 'created') {
    if (!r.youtubeUrl) flags.push({ label: 'Missing YouTube link', severity: 'bad' });
  }
  return flags;
}

function exceptionDot(r, context) {
  const flags = rowExceptions(r, context);
  if (!flags.length) return '';
  const worst = flags.some(f => f.severity === 'bad') ? 'bad' : 'warn';
  return `<span class="vm-exception-dot is-${worst}" title="${escapeHtml(flags.map(f => f.label).join(' · '))}"></span>`;
}

function rowExceptionClass(r, context) {
  const flags = rowExceptions(r, context);
  if (!flags.length) return '';
  return flags.some(f => f.severity === 'bad') ? 'has-exception is-bad-row' : 'has-exception';
}

/** "Bryson Murray" -> "BM" — never hardcoded, always derived from whatever staff name is actually on the record. */
function initialsFor(name) {
  if (!name) return '';
  return String(name).trim().split(/\s+/).slice(0, 2).map(p => p[0]).join('').toUpperCase();
}

/**
 * Video ID gets its own column with a copy button (the ID is what gets
 * pasted into lookups/listings); the exception dot and Has Tags badge
 * ride along here since this is the row's leading identifier. The
 * consignor line is hidden on desktop (it has its own column) and shown
 * on phones, where the Consignor column is dropped to save width.
 */
function videoIdCell(r, context) {
  return `
    <div class="vm-videoid-cell">
      <div class="vm-videoid-line">
        ${exceptionDot(r, context)}<span class="vm-videoid-text">${escapeHtml(r.baseVideoId)}${r.suffix ? `<span class="suffix">-${r.suffix}</span>` : ''}</span>
        <button class="vm-copy-id" data-copy-videoid="${escapeHtml(r.videoId)}" type="button" title="Copy Video ID" aria-label="Copy Video ID">
          <svg viewBox="0 0 16 16" fill="none" aria-hidden="true"><rect x="5.5" y="5.5" width="8" height="8" rx="1.3" stroke="currentColor" stroke-width="1.3"/><path d="M3 10.5H2.5A1.5 1.5 0 0 1 1 9V2.5A1.5 1.5 0 0 1 2.5 1H9A1.5 1.5 0 0 1 10.5 2.5V3" stroke="currentColor" stroke-width="1.3"/></svg>
        </button>
      </div>
      <div class="vm-videoid-consignor">${escapeHtml(r.consignorName)}</div>
      ${r.hasTags ? `<span class="vm-tag-badge">Has Tags</span>` : ''}
    </div>`;
}

function consignorCell(r) {
  return `<div class="vm-consignor-cell" title="${escapeHtml(r.consignorName)}">${escapeHtml(r.consignorName)}</div>`;
}

function cattleCell(r, ctx) {
  const sexLabel = ctx.ref.sexLabel(r.sexCode) || `Code ${r.sexCode}`;
  const sireLabel = ctx.ref.sireLabel(r.sireCode) || `Code ${r.sireCode}`;
  const damLabel = ctx.ref.damLabel(r.damCode) || `Code ${r.damCode}`;
  const { line1, line2 } = cattleSummaryTwoLine({ sexLabel, sireLabel, damLabel, weight: r.weight, monthYear: r.monthYear });
  return `
    <div class="vm-cattle-cell" title="${escapeHtml(`${line1} · ${line2}`)}">
      <div class="vm-cattle-line1">${escapeHtml(line1)}</div>
      <div class="vm-cattle-line2">${escapeHtml(line2)}</div>
    </div>`;
}

function clipsCell(r) {
  if (!r.clips.length) {
    return `<div class="vm-clips-cell"><span class="vm-clips-empty">—</span><button class="vm-clips-addlink" data-add-files="${escapeHtml(r.id)}" type="button">Add clips</button></div>`;
  }
  return `
    <button class="vm-clips-trigger" data-clips-trigger="${escapeHtml(r.id)}" type="button" title="View clips">
      <div class="vm-clips-count">${r.clips.length} clip${r.clips.length === 1 ? '' : 's'}</div>
    </button>`;
}

function statusIssueCell(r) {
  if (r.isDraft) return `<span class="vm-status-text is-bad">Upload Incomplete</span>`;
  if (!r.clips.length) return `<span class="vm-status-text is-warn">Waiting for Clips</span>`;
  return `<span class="vm-status-text is-ready">Ready to Build</span>`;
}

function usageCell(r) {
  const n = r.usage.length;
  if (!n) {
    return `<div class="vm-usage-cell"><span class="vm-usage-empty">—</span></div>`;
  }
  const sorted = [...r.usage].sort((a, b) => (b.auctionDate || '').localeCompare(a.auctionDate || ''));
  const allLots = sorted.flatMap(u => u.lots || []);
  const shown = allLots.slice(0, 3);
  const more = allLots.length > shown.length;
  return `
    <div class="vm-usage-cell" title="${n} auction usage record${n === 1 ? '' : 's'}">
      <svg viewBox="0 0 16 16" fill="none" class="vm-usage-icon" aria-hidden="true"><path d="M2 6.5 8 2l6 4.5M3 6v7h10V6" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round"/><path d="M6.5 13V9h3v4" stroke="currentColor" stroke-width="1.2"/></svg>
      <span class="vm-usage-lots">Lot${allLots.length === 1 ? '' : 's'} ${shown.map(escapeHtml).join(', ')}${more ? '…' : ''}</span>
    </div>`;
}

function publishedCell(r) {
  if (!r.youtubeUrl) {
    return `<span class="vm-cell" data-editable="true" data-id="${escapeHtml(r.id)}" data-field="videoLink" tabindex="0" title="Not published yet — paste a YouTube link"><span class="is-empty is-unpublished">Paste YouTube link…</span></span>`;
  }
  return `
    <span class="yt-actions">
      <button class="btn-icon-square" data-open-yt="${escapeHtml(r.id)}" title="Open YouTube Video">
        <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M21.6 7.2s-.2-1.5-.8-2.2c-.8-.9-1.7-.9-2.1-1C15.9 3.8 12 3.8 12 3.8h0s-3.9 0-6.7.2c-.4 0-1.3.1-2.1 1-.6.7-.8 2.2-.8 2.2S2.2 9 2.2 10.7v1.6c0 1.8.2 3.5.2 3.5s.2 1.5.8 2.2c.8.9 1.9.9 2.4 1 1.7.2 7.4.2 7.4.2s3.9 0 6.7-.2c.4 0 1.3-.1 2.1-1 .6-.7.8-2.2.8-2.2s.2-1.8.2-3.5v-1.6c0-1.8-.2-3.5-.2-3.5ZM9.9 14.6V8.4l5.4 3.1-5.4 3.1Z"/></svg>
      </button>
      <button class="btn-icon-square" data-copy-embed="${escapeHtml(r.id)}" title="Copy Embed Code">&lt;/&gt;</button>
      <button class="btn-icon-square" data-copy-link="${escapeHtml(r.id)}" title="Copy YouTube Link">
        <svg viewBox="0 0 16 16" fill="none" aria-hidden="true"><rect x="5.5" y="5.5" width="8" height="8" rx="1.3" stroke="currentColor" stroke-width="1.3"/><path d="M3 10.5H2.5A1.5 1.5 0 0 1 1 9V2.5A1.5 1.5 0 0 1 2.5 1H9A1.5 1.5 0 0 1 10.5 2.5V3" stroke="currentColor" stroke-width="1.3"/></svg>
      </button>
    </span>`;
}

function addedCell(r) {
  // Older records carry the generic actor ("Staff"/"Rep") as videoMaker —
  // fall back to the claim, then the YouTube link's adder; show nothing
  // rather than a meaningless "S".
  const generic = name => !name || name === 'Staff' || name === 'Rep';
  const maker = [r.videoMaker, r.workingOn, r.youtubeAddedBy].find(n => !generic(n));
  const initials = initialsFor(maker);
  return `
    <div class="vm-added-cell">
      <div>${formatDateShort(r.dateAdded)}</div>
      ${initials ? `<div class="vm-added-by">by ${escapeHtml(initials)}</div>` : ''}
    </div>`;
}

function editableCell(r, field, display, isEmpty = false) {
  return `<span class="vm-cell" data-editable="true" data-id="${escapeHtml(r.id)}" data-field="${field}" tabindex="0">${
    isEmpty ? '<span class="is-empty">—</span>' : (display || '<span class="is-empty">—</span>')
  }</span>`;
}

function workingOnCell(r) {
  if (r.workingOn) {
    return `<button class="vm-workingon-chip is-claimed ${claimColorClass(r.workingOn)}" data-workingon="${escapeHtml(r.id)}" type="button" title="Click to release">${escapeHtml(r.workingOn)}</button>`;
  }
  return `<button class="vm-workingon-chip" data-workingon="${escapeHtml(r.id)}" type="button">Claim</button>`;
}

/* =============================================================
 * Row rendering (two column sets) — no dedicated action column;
 * clicking anywhere on the row opens the drawer (see wireRows), and
 * the currently-open record stays visibly selected via .is-selected
 * (applied by app.js's paintSelectedRow(), not here, since which
 * record is selected can change without the table re-rendering).
 * ============================================================= */
function readyRowHtml(r, ctx, showWorkingOn) {
  return `
    <tr data-id="${escapeHtml(r.id)}" class="${rowExceptionClass(r, 'ready')} ${ctx.state.selectedId === r.id ? 'is-selected' : ''}">
      <td class="vm-col-check">${compareCheckboxCell(r)}</td>
      <td class="vm-col-videoid">${videoIdCell(r, 'ready')}</td>
      <td class="vm-col-consignor">${consignorCell(r)}</td>
      <td class="vm-col-cattle">${cattleCell(r, ctx)}</td>
      <td class="vm-col-clips">${clipsCell(r)}</td>
      <td class="vm-col-status">${statusIssueCell(r)}</td>
      ${showWorkingOn ? `<td class="vm-col-workingon">${workingOnCell(r)}</td>` : ''}
      <td class="vm-col-added">${addedCell(r)}</td>
    </tr>`;
}

function createdRowHtml(r, ctx) {
  return `
    <tr data-id="${escapeHtml(r.id)}" class="${rowExceptionClass(r, 'created')} ${ctx.state.selectedId === r.id ? 'is-selected' : ''}">
      <td class="vm-col-check">${compareCheckboxCell(r)}</td>
      <td class="vm-col-videoid">${videoIdCell(r, 'created')}</td>
      <td class="vm-col-consignor">${consignorCell(r)}</td>
      <td class="vm-col-cattle">${cattleCell(r, ctx)}</td>
      <td class="vm-col-clips">${clipsCell(r)}</td>
      <td class="vm-col-usage">${usageCell(r)}</td>
      <td class="vm-col-published">${publishedCell(r)}</td>
      <td class="vm-col-added">${addedCell(r)}</td>
    </tr>`;
}

/* =============================================================
 * ADD ROW — fast entry
 * ============================================================= */
function addRowHtml(colspan) {
  if (!addRowOpen) {
    return `<tr class="vm-addrow-row"><td colspan="${colspan}"><button class="vm-addrow-btn" id="vm-open-addrow" type="button">+ Add row</button></td></tr>`;
  }
  return `
    <tr class="vm-addrow-row">
      <td colspan="${colspan}">
        <div style="display:flex;align-items:center;gap:10px;">
          <input type="text" id="vm-addrow-input" class="vm-videoid-input" placeholder="Type Video ID, e.g. 21.2.2.2.450.0826, then press Tab or Enter" autocomplete="off" />
          <button class="btn btn-sm btn-ghost" id="vm-close-addrow" type="button">Cancel</button>
        </div>
        <div id="vm-addrow-feedback" style="margin-top:6px;"></div>
      </td>
    </tr>`;
}

function wireAddRow(tbody, ctx) {
  const openBtn = tbody.querySelector('#vm-open-addrow');
  if (openBtn) openBtn.addEventListener('click', () => { addRowOpen = true; ctx.refresh(); });

  const closeBtn = tbody.querySelector('#vm-close-addrow');
  if (closeBtn) closeBtn.addEventListener('click', () => { addRowOpen = false; ctx.refresh(); });

  const input = tbody.querySelector('#vm-addrow-input');
  if (!input) return;
  input.focus();

  const commit = async () => {
    const raw = input.value.trim();
    if (!raw) return;
    const feedback = tbody.querySelector('#vm-addrow-feedback');
    const outcome = await handleIdEntryLoop(raw, ctx, feedback);
    if (!outcome) return;

    if (outcome.type === 'open') { addRowOpen = false; ctx.openDrawer(outcome.existing.id); return; }

    if (outcome.type === 'add-to-existing') {
      addRowOpen = false;
      showToast(`Opening ${outcome.existing.videoId} to add files`);
      ctx.openDrawer(outcome.existing.id);
      return;
    }

    let suffix = outcome.fields.suffix || null;
    if (outcome.type === 'create-separate') suffix = await ctx.repo.nextSuffixFor(outcome.baseId);

    // Always 'ready', not ctx.state.statusTab — see the matching comment
    // on the Upload modal's submit handler in ui-modals.js.
    const record = await ctx.repo.createVideo({
      ...outcome.fields, suffix, status: 'ready',
    }, 'Staff');
    showToast(`Created ${record.videoId}`);
    addRowOpen = false;
    ctx.refresh();
  };

  input.addEventListener('keydown', e => {
    if (e.key === 'Enter' || e.key === 'Tab') { e.preventDefault(); commit(); }
    if (e.key === 'Escape') { addRowOpen = false; ctx.refresh(); }
  });
}

/* =============================================================
 * Row interaction wiring (delegated) — clicking anywhere on a row
 * not otherwise interactive opens the drawer.
 * ============================================================= */
function wireRows(tbody, ctx) {
  tbody.addEventListener('click', async e => {
   try {
    const compareCheck = e.target.closest('[data-compare]');
    if (compareCheck) {
      e.stopPropagation();
      const id = compareCheck.dataset.compare;
      if (compareCheck.checked) {
        const rec = await ctx.repo.getVideoById(id);
        compareSelection.set(id, rec);
      } else {
        compareSelection.delete(id);
      }
      paintCompareBar(ctx);
      return;
    }

    const clipsTrigger = e.target.closest('[data-clips-trigger]');
    if (clipsTrigger) {
      const rec = await ctx.repo.getVideoById(clipsTrigger.dataset.clipsTrigger);
      openClipsPopover(clipsTrigger, rec, ctx);
      return;
    }

    const editable = e.target.closest('.vm-cell[data-editable="true"]');
    if (editable && !editable.classList.contains('editing')) { startEdit(editable, ctx); return; }

    const addFilesBtn = e.target.closest('[data-add-files]');
    if (addFilesBtn) { pickFilesForRow(addFilesBtn.dataset.addFiles, ctx); return; }

    const copyIdBtn = e.target.closest('[data-copy-videoid]');
    if (copyIdBtn) {
      await copyToClipboard(copyIdBtn.dataset.copyVideoid);
      showToast(`Copied ${copyIdBtn.dataset.copyVideoid}`);
      return;
    }

    const copyLinkBtn = e.target.closest('[data-copy-link]');
    if (copyLinkBtn) {
      const rec = await ctx.repo.getVideoById(copyLinkBtn.dataset.copyLink);
      await copyToClipboard(cleanYoutubeUrl(rec));
      showToast('Copied');
      return;
    }

    const copyEmbedBtn = e.target.closest('[data-copy-embed]');
    if (copyEmbedBtn) {
      const rec = await ctx.repo.getVideoById(copyEmbedBtn.dataset.copyEmbed);
      await copyToClipboard(rec.embedCode);
      showToast('Copied');
      return;
    }

    const openYtBtn = e.target.closest('[data-open-yt]');
    if (openYtBtn) {
      const rec = await ctx.repo.getVideoById(openYtBtn.dataset.openYt);
      window.open(cleanYoutubeUrl(rec), '_blank', 'noopener');
      return;
    }

    const workingOnBtn = e.target.closest('[data-workingon]');
    if (workingOnBtn) {
      const rec = await ctx.repo.getVideoById(workingOnBtn.dataset.workingon);
      if (rec.workingOn) {
        await ctx.repo.clearWorkingOn(rec.id, 'Staff');
        showToast('Released');
        ctx.refresh();
      } else {
        openStaffPopover(workingOnBtn, rec, ctx);
      }
      return;
    }

    // No dedicated "Open" button — clicking anywhere else on a data row
    // (that isn't one of the interactive controls handled above) opens
    // the drawer directly.
    const tr = e.target.closest('tr[data-id]');
    if (tr) ctx.openDrawer(tr.dataset.id);
   } catch (err) {
     // Whole-handler catch rather than one per branch — this delegated
     // click handler covers a dozen+ different actions (claim/release,
     // copy link, open drawer, etc.); without this, any of them
     // failing (a conflict from item 6's optimistic-concurrency check,
     // a dropped connection, ...) was an unhandled rejection with zero
     // user-visible feedback.
     showToast(err.message || 'Something went wrong — try again');
     ctx.refresh();
   }
  });
}

function startEdit(span, ctx) {
  const field = span.dataset.field;
  const id = span.dataset.id;
  const raw = span.textContent.trim() === 'Paste YouTube link…' ? '' : span.textContent.trim();
  span.classList.add('editing');
  editingActive = true;

  const input = document.createElement('input');
  input.className = 'vm-edit-input';
  input.value = raw;
  input.style.cssText = 'width:100%;background:transparent;border:none;color:inherit;font:inherit;outline:none;';
  span.innerHTML = '';
  span.appendChild(input);
  input.focus();
  input.select();

  const finish = async (commit) => {
    span.classList.remove('editing');
    editingActive = false;
    if (!commit) { ctx.refresh(); return; }
    const value = input.value.trim();
    try {
      await applyFieldEdit(id, field, value, ctx);
    } catch (err) {
      showToast(err.message || 'Could not save — try again');
    }
    ctx.refresh();
  };

  input.addEventListener('keydown', e => {
    if (e.key === 'Enter') { e.preventDefault(); finish(true); }
    if (e.key === 'Escape') { e.preventDefault(); finish(false); }
    if (e.key === 'Tab') { finish(true); }
  });
  input.addEventListener('blur', () => finish(true));
}

async function applyFieldEdit(id, field, value, ctx) {
  if (field === 'videoLink') {
    if (!value) return;
    const ytId = extractYoutubeId(value);
    if (!ytId) { showToast('Could not read a YouTube link from that'); return; }
    return ctx.repo.setYoutube(id, { youtubeUrl: value.startsWith('http') ? value : `https://youtu.be/${ytId}`, youtubeId: ytId }, 'Staff');
  }
}

function extractYoutubeId(link) {
  const trimmed = link.trim();
  if (trimmed.length > 100) return null;
  const m = trimmed.match(/^(?:https?:\/\/)?(?:www\.)?(?:youtube\.com\/(?:watch\?v=|embed\/)|youtu\.be\/)([a-zA-Z0-9_-]{5,})/i);
  if (m) return m[1];
  if (/^[a-zA-Z0-9_-]{5,}$/.test(trimmed)) return trimmed;
  return null;
}

/* =============================================================
 * Clips popover — click "N clips" to see the individual files
 * without leaving the table. Monochrome, no per-clip colored icons.
 * ============================================================= */
function closeClipsPopover() {
  const existing = document.getElementById('vm-active-popover');
  if (existing) {
    if (existing._cleanup) existing._cleanup();
    existing.remove();
  }
}

function openClipsPopover(anchorEl, rec, ctx) {
  closeClipsPopover();
  const rect = anchorEl.getBoundingClientRect();
  const pop = document.createElement('div');
  pop.className = 'vm-popover';
  pop.id = 'vm-active-popover';
  const width = 300;
  pop.style.top = `${Math.min(rect.bottom + 6, window.innerHeight - 200)}px`;
  pop.style.left = `${Math.max(8, Math.min(rect.left, window.innerWidth - width - 8))}px`;
  pop.innerHTML = `
    <div class="vm-popover-title">${rec.clips.length} Source Clip${rec.clips.length === 1 ? '' : 's'}</div>
    ${rec.clips.map(c => `
      <div class="vm-popover-clip-row">
        <svg class="vm-popover-clip-icon" viewBox="0 0 24 24" fill="none"><path d="M4 6h11a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2Z" stroke="currentColor" stroke-width="1.6"/><path d="M17 10.5 22 8v8l-5-2.5" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/></svg>
        <span class="vm-popover-clip-name">${escapeHtml(c.filename)}</span>
        <span class="vm-popover-clip-dur">${formatDuration(c.durationSec)}</span>
        <button class="vm-popover-play" data-play-clip="${escapeHtml(c.id)}" type="button" title="Preview"><svg viewBox="0 0 12 12" fill="currentColor"><path d="M3 2l7 4-7 4V2z"/></svg></button>
      </div>
    `).join('')}
    <div class="vm-popover-footer"><button class="btn btn-sm btn-block" id="pop-download-all" type="button">Download All</button></div>
  `;
  document.body.appendChild(pop);

  pop.querySelector('#pop-download-all').addEventListener('click', () => downloadAll(rec.id, ctx));
  pop.querySelectorAll('[data-play-clip]').forEach(btn => btn.addEventListener('click', () => {
    const clip = rec.clips.find(c => c.id === btn.dataset.playClip);
    previewClip(clip);
  }));

  function outsideHandler(e) { if (!pop.contains(e.target) && e.target !== anchorEl) closeClipsPopover(); }
  function escHandler(e) { if (e.key === 'Escape') closeClipsPopover(); }
  setTimeout(() => document.addEventListener('click', outsideHandler), 0);
  document.addEventListener('keydown', escHandler);
  pop._cleanup = () => {
    document.removeEventListener('click', outsideHandler);
    document.removeEventListener('keydown', escHandler);
  };
}

/* =============================================================
 * Working On — staff picker popover, click "Claim" to open
 * ============================================================= */
function closeStaffPopover() {
  const existing = document.getElementById('vm-active-staff-popover');
  if (existing) {
    if (existing._cleanup) existing._cleanup();
    existing.remove();
  }
}

function openStaffPopover(anchorEl, rec, ctx) {
  closeStaffPopover();
  const staff = ctx.ref.getStaffList();
  const rect = anchorEl.getBoundingClientRect();
  const pop = document.createElement('div');
  pop.className = 'vm-popover vm-popover-narrow';
  pop.id = 'vm-active-staff-popover';
  const width = 180;
  pop.style.top = `${Math.min(rect.bottom + 6, window.innerHeight - 200)}px`;
  pop.style.left = `${Math.max(8, Math.min(rect.left, window.innerWidth - width - 8))}px`;
  pop.innerHTML = `
    <div class="vm-popover-title">Who's building this?</div>
    ${staff.map(s => `<button class="vm-popover-staff-option" data-claim-staff="${escapeHtml(s.name)}" type="button">${escapeHtml(s.name)}</button>`).join('')}
  `;
  document.body.appendChild(pop);

  pop.querySelectorAll('[data-claim-staff]').forEach(btn => btn.addEventListener('click', async () => {
    try {
      await ctx.repo.setWorkingOn(rec.id, btn.dataset.claimStaff, 'Staff');
      showToast(`${btn.dataset.claimStaff} is building this now`);
    } catch (err) {
      showToast(err.message || 'Could not claim this — try again');
    }
    closeStaffPopover();
    ctx.refresh();
  }));

  function outsideHandler(e) { if (!pop.contains(e.target) && e.target !== anchorEl) closeStaffPopover(); }
  function escHandler(e) { if (e.key === 'Escape') closeStaffPopover(); }
  setTimeout(() => document.addEventListener('click', outsideHandler), 0);
  document.addEventListener('keydown', escHandler);
  pop._cleanup = () => {
    document.removeEventListener('click', outsideHandler);
    document.removeEventListener('keydown', escHandler);
  };
}

function previewClip(clip) {
  if (!clip || !clip.downloadUrl) { showToast('This clip has no file to preview yet'); return; }
  window.open(clip.downloadUrl, '_blank', 'noopener');
}

/* =============================================================
 * Files: add + download
 * ============================================================= */
function pickFilesForRow(id, ctx) {
  const input = document.createElement('input');
  input.type = 'file';
  input.accept = 'video/*';
  input.multiple = true;
  input.addEventListener('change', async () => {
    const files = [...input.files];
    if (!files.length) return;
    showToast(`Uploading ${files.length} clip${files.length === 1 ? '' : 's'}…`);
    const clips = [];
    for (const file of files) {
      try {
        const result = await StorageData.uploadClip(id, file);
        clips.push({
          id: 'clip_' + Math.random().toString(36).slice(2, 10),
          filename: file.name,
          swatch: Math.floor(Math.random() * 8),
          durationSec: null,
          sizeBytes: file.size,
          uploader: 'Staff',
          uploadedAt: new Date().toISOString(),
          isOriginal: true,
          storagePath: result.storagePath,
          downloadUrl: result.downloadUrl,
        });
      } catch (err) {
        showToast(`Failed to upload ${file.name}: ${err.message}`);
      }
    }
    if (!clips.length) return;
    await ctx.repo.addClips(id, clips, 'Staff');
    showToast(`${clips.length} clip(s) added`);
    ctx.refresh();
  });
  input.click();
}

async function downloadAll(id, ctx) {
  const rec = await ctx.repo.getVideoById(id);
  const real = rec.clips.filter(c => c.downloadUrl);
  if (!real.length) {
    showToast('No files to download yet');
    return;
  }
  const { total, failed } = await StorageData.downloadClips(real, (n, of) =>
    showToast(of > 1 ? `Downloading ${n} of ${of}…` : 'Downloading…'));
  if (failed) showToast(`${failed} of ${total} download${total === 1 ? '' : 's'} failed`);
}
