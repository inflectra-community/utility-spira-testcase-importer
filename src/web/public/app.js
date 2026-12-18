'use strict';

const $ = (id) => document.getElementById(id);
const api = {
  async get(url) { const r = await fetch(url); return r.json(); },
  async post(url, body) {
    const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) });
    return r.json();
  },
};

let selectedFile = null;
let selectedFormat = null; // 'zephyr' | 'excel'
let selectedSheet = null;  // chosen worksheet name (Excel, multi-sheet)

// ── Tabs ──────────────────────────────────────────────────────────────────
document.querySelectorAll('nav button').forEach((btn) => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('nav button').forEach((b) => b.classList.remove('active'));
    btn.classList.add('active');
    $('tab-settings').classList.toggle('hidden', btn.dataset.tab !== 'settings');
    $('tab-import').classList.toggle('hidden', btn.dataset.tab !== 'import');
    if (btn.dataset.tab === 'import') { refreshFiles(); refreshLinkPlan(); }
  });
});

// ── Pending test set links ─────────────────────────────────────────────────
// Test Sets can contain test cases from another project in the same export.
// Those members are saved in a link plan and linked once the test cases exist.
function renderLinkPlan(data, justLinked) {
  const card = $('linkPlanCard');
  const entries = (data && data.entries) || [];
  if (!entries.length) {
    // Nothing waiting. Only show the card if we just finished linking something.
    if (justLinked && justLinked.length) {
      card.classList.remove('hidden');
      $('linkPlanBody').innerHTML = '<div class="status ok">All pending test set members are now linked.</div>';
    } else {
      card.classList.add('hidden');
      $('linkPlanBody').innerHTML = '';
    }
    return;
  }
  card.classList.remove('hidden');
  const rows = entries.map((e) =>
    `<tr><td>${escapeHtml(e.testSetName)}</td><td>${e.pendingCount}</td>` +
    `<td>${escapeHtml(e.projects.join(', '))}</td>` +
    `<td class="muted">${escapeHtml(e.sample.join(', '))}${e.pendingCount > e.sample.length ? ' …' : ''}</td></tr>`).join('');
  $('linkPlanBody').innerHTML =
    `<div class="status warn"><strong>${data.pendingTotal} test set member(s)</strong> are waiting for their test case ` +
    `to be imported into this product. They'll be linked automatically after the next import, or you can check now.</div>` +
    '<table class="map-table" style="margin-top:8px;"><thead><tr><th>Test Set</th><th>Waiting</th><th>From project</th><th>Test cases</th></tr></thead>' +
    `<tbody>${rows}</tbody></table>` +
    '<button class="ghost" id="linkPlanResolveBtn" style="margin-top:10px;">Check &amp; link now</button>' +
    '<div id="linkPlanResult" style="margin-top:8px;"></div>';
  $('linkPlanResolveBtn').addEventListener('click', async () => {
    const out = $('linkPlanResult');
    out.innerHTML = '<div class="status warn">Checking Spira…</div>';
    const r = await api.post('/api/link-plan/resolve', {});
    if (!r.ok) { out.innerHTML = `<div class="status err">${escapeHtml(r.error || 'Failed.')}</div>`; return; }
    const linkedTotal = r.linked.reduce((n, l) => n + l.count, 0);
    renderLinkPlan({ entries: r.entries, pendingTotal: r.pendingTotal }, r.linked);
    if (r.entries.length || linkedTotal) {
      const msg = linkedTotal
        ? `Linked ${linkedTotal} member(s)${r.pendingTotal ? `; ${r.pendingTotal} still waiting` : ''}.`
        : 'Nothing could be linked yet — the test cases for those members aren\'t in this product.';
      const el = $('linkPlanResult');
      if (el) el.innerHTML = `<div class="status ${linkedTotal ? 'ok' : 'warn'}">${escapeHtml(msg)}</div>`;
    }
    if (r.errors && r.errors.length) {
      const el = $('linkPlanResult');
      if (el) el.innerHTML += `<div class="status err" style="margin-top:6px;">${r.errors.map(escapeHtml).join('<br>')}</div>`;
    }
  });
}

async function refreshLinkPlan() {
  try { renderLinkPlan(await api.get('/api/link-plan')); } catch { /* best effort */ }
}

function setStatus(el, kind, msg) {
  el.innerHTML = `<div class="status ${kind}">${msg}</div>`;
}

// ── Settings ────────────────────────────────────────────────────────────────
async function loadSettings() {
  const { settings } = await api.get('/api/settings');
  $('spiraUrl').value = settings.spira.baseUrl || '';
  $('spiraUser').value = settings.spira.username || '';
  $('spiraProject').value = settings.spira.projectId || '';
  $('spiraKey').value = settings.spira.apiKey || '';
  $('rootFolder').value = settings.import.rootFolder || '';
  $('llmProvider').value = settings.llm.provider || 'bedrock';
  $('llmModel').value = settings.llm.model || '';
  $('llmRegion').value = settings.llm.region || '';
  $('llmKey').value = settings.llm.apiKey || '';
}

function gatherSettings() {
  return {
    spira: {
      baseUrl: $('spiraUrl').value.trim(),
      username: $('spiraUser').value.trim(),
      apiKey: $('spiraKey').value.trim(),
      projectId: Number($('spiraProject').value) || 0,
    },
    llm: {
      provider: $('llmProvider').value,
      model: $('llmModel').value.trim(),
      region: $('llmRegion').value.trim() || undefined,
      apiKey: $('llmKey').value.trim() || undefined,
    },
    import: { rootFolder: $('rootFolder').value.trim() || undefined },
  };
}

$('saveSettings').addEventListener('click', async () => {
  await api.post('/api/settings', gatherSettings());
  setStatus($('settingsStatus'), 'ok', 'Settings saved.');
});

$('testConn').addEventListener('click', async () => {
  setStatus($('settingsStatus'), 'warn', 'Testing connection…');
  await api.post('/api/settings', gatherSettings());
  const r = await api.post('/api/test-connection');
  if (r.ok) {
    setStatus($('settingsStatus'), 'ok',
      `Connected to project ${r.project.id} (template ${r.project.templateId}). ` +
      `${r.counts.customProperties} custom properties, ${r.counts.priorities} priorities, ${r.counts.statuses} statuses.`);
  } else {
    setStatus($('settingsStatus'), 'err', r.error || 'Connection failed.');
  }
});

// ── Files ─────────────────────────────────────────────────────────────────
async function refreshFiles() {
  const { files } = await api.get('/api/files');
  const list = $('fileList');
  list.innerHTML = '';
  if (!files.length) {
    list.innerHTML = '<p class="muted">No sources in input/ yet.</p>';
    return;
  }
  files.forEach((f) => {
    const isExcel = !f.isDirectory && /\.xlsx?$/i.test(f.name);
    const selectable = f.isZephyrBundle || isExcel;
    const div = document.createElement('div');
    div.className = 'file-item';
    const tag = f.isZephyrBundle ? '<span class="badge">Zephyr</span>'
      : isExcel ? '<span class="badge" style="background:#0d5563;color:#fff;">Excel</span>'
      : f.isDirectory ? '<span class="muted">folder</span>' : '<span class="muted">file</span>';
    // `bundleLabel` is set for sub-bundles of a multi-project export; show the
    // friendly "Export › Project" label but keep selecting by the real name.
    const label = f.bundleLabel || f.name;
    div.innerHTML = `<span>${escapeHtml(label)}</span> ${tag}`;
    if (selectable) {
      div.addEventListener('click', () => {
        document.querySelectorAll('.file-item').forEach((i) => i.classList.remove('selected'));
        div.classList.add('selected');
        selectedFile = f.name;
        selectedFormat = f.isZephyrBundle ? 'zephyr' : 'excel';
        $('parseBtn').disabled = false;
      });
    } else {
      div.style.opacity = '0.6';
      div.title = 'Select a Zephyr bundle folder or an .xlsx file';
    }
    list.appendChild(div);
  });
}

$('uploadBtn').addEventListener('click', async () => {
  const input = $('fileInput');
  if (!input.files.length) { setStatus($('parseStatus'), 'warn', 'Pick a file first.'); return; }
  const fd = new FormData();
  fd.append('file', input.files[0]);
  setStatus($('parseStatus'), 'warn', 'Uploading…');
  const r = await fetch('/api/upload', { method: 'POST', body: fd }).then((x) => x.json());
  if (r.ok) { setStatus($('parseStatus'), 'ok', `Uploaded ${r.name}.`); refreshFiles(); }
  else setStatus($('parseStatus'), 'err', r.error || 'Upload failed.');
});

// ── Parse ─────────────────────────────────────────────────────────────────
function hideFrom(...ids) { ids.forEach((id) => $(id).classList.add('hidden')); }

async function doParse(sheet) {
  setStatus($('parseStatus'), 'warn', sheet ? `Parsing "${sheet}"…` : 'Parsing…');
  hideFrom('sheetCard', 'mappingCard', 'planCard', 'progressCard');
  const r = await api.post('/api/parse', { name: selectedFile, sheet });
  if (!r.ok) { setStatus($('parseStatus'), 'err', r.error || 'Parse failed.'); return; }

  if (r.format === 'excel' && r.needsSheetSelection) {
    setStatus($('parseStatus'), 'ok', 'Workbook has multiple sheets.');
    renderSheetChoices(r.sheets);
    return;
  }
  if (r.format === 'excel') {
    selectedSheet = r.sheet;
    setStatus($('parseStatus'), 'ok', `Parsed worksheet "${r.sheet}".`);
    renderMapping(r.mapping, {
      llmFailed: r.llmFailed,
      llmError: r.llmError,
      resolved: r.resolvedColumnCount,
      unresolved: r.unresolvedColumnCount,
      hasUnresolved: r.hasUnresolved,
    });
    return;
  }
  // Zephyr
  setStatus($('parseStatus'), 'ok', 'Parsed successfully.');
  renderPlan(r.plan, { hasGaps: r.hasGaps });
}

$('parseBtn').addEventListener('click', () => { if (selectedFile) doParse(); });

function renderSheetChoices(sheets) {
  $('sheetCard').classList.remove('hidden');
  const list = $('sheetList');
  list.innerHTML = '';
  sheets.forEach((sh) => {
    const div = document.createElement('div');
    div.className = 'file-item';
    div.innerHTML = `<span>${sh.name}</span> <span class="muted">${sh.rowCount} rows, ${sh.columns} columns</span>`;
    div.addEventListener('click', () => doParse(sh.name));
    list.appendChild(div);
  });
}

// ── Excel mapping review ─────────────────────────────────────────────────────
function renderMapping(mapping, info) {
  info = info || {};
  $('mappingCard').classList.remove('hidden');
  $('mappingConfidence').textContent = `${Math.round(mapping.confidence * 100)}% confidence`;

  // Status reflects actual state: warn if the LLM failed, otherwise neutral/ok.
  if (info.llmFailed) {
    setStatus($('mappingStatus'), 'warn',
      'The AI mapping step was unavailable, so this mapping is from the built-in rules only. ' +
      'Review it carefully.' + (info.llmError ? `<br><span class="muted">Reason: ${escapeHtml(info.llmError)}</span>` : ''));
  } else {
    const bits = [];
    if (typeof info.resolved === 'number') bits.push(`${info.resolved} columns matched automatically`);
    if (typeof info.unresolved === 'number' && info.unresolved > 0) bits.push(`${info.unresolved} needed the AI`);
    setStatus($('mappingStatus'), 'ok', bits.length ? bits.join(', ') + '.' : 'Mapping ready for review.');
  }

  const tbody = $('mappingTable').querySelector('tbody');
  tbody.innerHTML = mapping.fieldMappings.map((fm) => {
    const ignored = fm.transformType === 'ignore';
    return `<tr${ignored ? ' style="opacity:.55"' : ''}>` +
      `<td>${escapeHtml(fm.sourceColumn)}</td>` +
      `<td>${ignored ? '<em>ignored</em>' : escapeHtml(fm.targetField)}</td>` +
      `<td>${fm.transformType}</td></tr>`;
  }).join('');

  const vs = mapping.valueSuggestions || [];
  const box = $('valueSuggestions');
  if (vs.length === 0) {
    box.innerHTML = '';
  } else {
    box.innerHTML = '<h3 style="font-size:14px;color:var(--teal);margin:16px 0 6px;">Value mappings</h3>' +
      '<table><thead><tr><th>Field</th><th>Source value</th><th>Maps to</th></tr></thead><tbody>' +
      vs.map((v, i) => {
        const opts = ['<option value="SKIP">(skip — leave blank)</option>']
          .concat((v.options || []).map((o) =>
            `<option value="${escapeAttr(o)}"${o === v.suggestedTarget ? ' selected' : ''}>${escapeHtml(o)}</option>`));
        return `<tr><td>${escapeHtml(v.field)}</td><td>${escapeHtml(v.sourceValue)}</td>` +
          `<td><select data-field="${escapeAttr(v.field)}" data-src="${escapeAttr(v.sourceValue)}">${opts.join('')}</select></td></tr>`;
      }).join('') + '</tbody></table>';
  }

  $('mappingNotes').innerHTML = (mapping.notes || []).map((n) => `• ${escapeHtml(n)}`).join('<br>') +
    (mapping.unmappedSourceColumns && mapping.unmappedSourceColumns.length
      ? `<br><span style="color:var(--warn)">Unmapped: ${escapeHtml(mapping.unmappedSourceColumns.join(', '))}</span>` : '');

  // Show the "export template changes" action only when there are unresolved columns.
  const provBtn = $('provisionerBtn');
  if (info.hasUnresolved) provBtn.classList.remove('hidden');
  else provBtn.classList.add('hidden');
  $('provisionerBox').classList.add('hidden');
  $('provResult').innerHTML = '';
}

function collectValueEdits() {
  return [...document.querySelectorAll('#valueSuggestions select')].map((sel) => ({
    field: sel.dataset.field,
    sourceValue: sel.dataset.src,
    target: sel.value,
  }));
}

$('acceptMappingBtn').addEventListener('click', async () => {
  setStatus($('mappingStatus'), 'warn', 'Applying mapping, transforming and validating…');
  const r = await api.post('/api/excel/accept', { valueEdits: collectValueEdits() });
  if (!r.ok) { setStatus($('mappingStatus'), 'err', r.error || 'Failed.'); return; }
  setStatus($('mappingStatus'), 'ok', 'Mapping accepted.');
  renderPlan(r.plan);
});

$('feedbackBtn').addEventListener('click', () => $('feedbackBox').classList.toggle('hidden'));

$('feedbackSubmit').addEventListener('click', async () => {
  const feedback = $('feedbackText').value.trim();
  if (!feedback) return;
  setStatus($('mappingStatus'), 'warn', 'Regenerating mapping with your feedback…');
  const r = await api.post('/api/excel/feedback', { feedback });
  if (!r.ok) { setStatus($('mappingStatus'), 'err', r.error || 'Failed.'); return; }
  $('feedbackText').value = '';
  $('feedbackBox').classList.add('hidden');
  renderMapping(r.mapping, { regenerated: true });
  setStatus($('mappingStatus'), 'ok', 'Mapping regenerated from your feedback.');
});

// ── SpiraProvisioner export ──────────────────────────────────────────────────
$('provisionerBtn').addEventListener('click', () => $('provisionerBox').classList.toggle('hidden'));

// Shared provisioner generate+download+summary, used by both Excel and Zephyr.
// The program/product names aren't asked for: the importer is already bound to
// one Spira product, and the server reads the real names from it.
async function generateProvisioner(endpoint, resultId, body) {
  const resultEl = $(resultId);
  resultEl.innerHTML = '<div class="status warn">Generating…</div>';
  const r = await api.post(endpoint, body || {});
  if (!r.ok) { resultEl.innerHTML = `<div class="status err">${escapeHtml(r.error || 'Failed.')}</div>`; return; }
  if (r.empty) { resultEl.innerHTML = `<div class="status ok">${escapeHtml(r.message)}</div>`; return; }

  // Download the structure file.
  const blob = new Blob([JSON.stringify(r.config, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = r.filename;
  document.body.appendChild(a); a.click(); a.remove();
  URL.revokeObjectURL(url);

  let html = `<div class="status ok">Downloaded <strong>${escapeHtml(r.filename)}</strong>. Run SpiraProvisioner with it, then re-run this import.</div>`;
  if (r.newFields && r.newFields.length) {
    html += '<h3 style="font-size:14px;color:var(--teal);margin:12px 0 6px;">New custom properties</h3>' +
      '<table><thead><tr><th>Name</th><th>Type</th><th>Variability</th><th>Unique values</th></tr></thead><tbody>' +
      r.newFields.map((f) =>
        `<tr><td>${escapeHtml(f.name)}</td><td>${f.type}</td><td>${f.variability}%</td><td>${f.uniqueValues}</td></tr>`).join('') +
      '</tbody></table>';
  }
  if (r.missingValues && r.missingValues.length) {
    html += '<h3 style="font-size:14px;color:var(--teal);margin:12px 0 6px;">List values to add</h3>' +
      '<table><thead><tr><th>Property</th><th>Type</th><th>Values added</th><th>Sample</th></tr></thead><tbody>' +
      r.missingValues.map((m) =>
        `<tr><td>${escapeHtml(m.property)}</td><td>${escapeHtml(m.type || 'list')}</td><td>${m.added}</td><td>${escapeHtml(m.sample.join(', '))}</td></tr>`).join('') +
      '</tbody></table>';
  }
  // Guidance: the list-vs-text type is inferred from the values seen, which can
  // be wrong on small samples. Prompt the user to review before provisioning.
  if (r.newFields && r.newFields.length) {
    html += '<div class="status warn" style="margin-top:12px;">' +
      '<strong>Before you run SpiraProvisioner, review the field types above.</strong><br>' +
      'Each type (<em>list</em> vs <em>text</em>) is a best guess based on the values found in this source. ' +
      'A column with only a few distinct values here may actually be a drop-down (list) in your process, ' +
      'and vice-versa. The downloaded file is plain JSON — edit a field\'s <code>"type"</code> ' +
      '(and add a <code>"values"</code> array for lists) if the guess is off.' +
      '</div>';
  }
  if (r.unprovisionable && r.unprovisionable.length) {
    html += `<p class="muted" style="margin-top:10px;">Not provisionable here (add manually in Spira): ${escapeHtml(r.unprovisionable.join(', '))}</p>`;
  }
  resultEl.innerHTML = html;
}

$('provGenerate').addEventListener('click', () =>
  generateProvisioner('/api/excel/provisioner', 'provResult'));

// Collects the per-field type choices for NEW fields. "auto" is omitted so the
// server's inference decides; only explicit overrides are sent.
function chosenFieldTypes() {
  const out = {};
  document.querySelectorAll('.zType').forEach((sel) => {
    if (sel.value !== 'auto') out[sel.dataset.field] = sel.value;
  });
  return out;
}

$('zProvGenerate').addEventListener('click', () =>
  generateProvisioner('/api/zephyr/provisioner', 'zProvResult', { fieldTypes: chosenFieldTypes() }));

$('zProvApply').addEventListener('click', async () => {
  const dups = [...document.querySelectorAll('.zType[data-existing]')]
    .filter((s) => s.value !== 'auto')
    .map((s) => `  • "${s.selectedOptions[0].dataset.newname}" (next to "${s.dataset.base}")`);
  let msg = 'This will add the listed values and fields directly to this Spira product\'s template.';
  if (dups.length) {
    msg += `\n\nIt will also create ${dups.length} new field(s) alongside existing ones:\n${dups.join('\n')}` +
      '\n\nThe existing fields stay, so the product will have duplicate fields.';
  }
  if (!confirm(`${msg}\n\nContinue?`)) return;
  const body = { fieldTypes: chosenFieldTypes() };
  const resultEl = $('zProvResult');
  resultEl.innerHTML = '<div class="status warn">Applying to Spira…</div>';
  let r = await api.post('/api/zephyr/provision-apply', body);
  // The template is shared with other products: everything created lands on them too.
  if (!r.ok && r.needsSharedConfirm) {
    const names = r.products.map((p) => `  • #${p.productId} ${p.name}`).join('\n');
    const ok = confirm(
      `Template #${r.templateId} is also used by ${r.products.length} other product(s):\n${names}\n\n` +
      'Fields and lists created now will appear in ALL of them, and lists can only be removed by hand. ' +
      'Usually you want a product with its own template instead.\n\nApply to the shared template anyway?',
    );
    if (!ok) { resultEl.innerHTML = '<div class="status warn">Not applied. Nothing was changed.</div>'; return; }
    r = await api.post('/api/zephyr/provision-apply', { ...body, confirmShared: true });
  }
  if (!r.ok) { resultEl.innerHTML = `<div class="status err">${escapeHtml(r.error || 'Failed.')}</div>`; return; }
  if (r.empty) { resultEl.innerHTML = `<div class="status ok">${escapeHtml(r.message)}</div>`; return; }

  const res = r.result;
  let html = '';
  // The template got a broken field (Spira stored something we didn't ask for).
  if (r.templateBroken) {
    const link = r.adminUrl ? ` <a href="${escapeAttr(r.adminUrl)}" target="_blank" rel="noopener">Open Custom Properties</a>` : '';
    html += `<div class="status err"><strong>Do not import.</strong> ${escapeHtml(r.templateBroken)}${link}</div>`;
  }
  html += `<div class="status ok">Applied to Spira: added <strong>${res.totals.valuesAdded}</strong> list value(s), ` +
    `created <strong>${res.totals.propertiesCreated}</strong> field(s)` +
    (res.totals.replacementFields ? `, <strong>${res.totals.replacementFields}</strong> replacement field(s)` : '') +
    ` and <strong>${res.totals.componentsCreated || 0}</strong> component(s). <strong>Parse again</strong> before importing.</div>`;
  // Select / Multi-select fields: Spira's API can't attach a list to a field, so
  // the lists are ready and an admin creates the fields. Shown first: the import
  // can't use these fields until it's done.
  if (res.manualFields && res.manualFields.length) {
    const link = r.adminUrl
      ? `<a href="${escapeAttr(r.adminUrl)}" target="_blank" rel="noopener">Open Custom Properties</a>`
      : '<strong>Administration → Custom Properties</strong>';
    html += '<div class="status warn" style="margin-top:10px;">' +
      `<strong>Create ${res.manualFields.length} field(s) in Spira before importing.</strong> ` +
      'Their lists, with all the values, are ready. Spira only lets you attach a list to a field in its admin screen. ' +
      `${link}, then for each row click <em>Add</em>, enter the name, choose the type and pick the list. Then parse again.` +
      '<table style="margin-top:8px;"><thead><tr><th>Field name</th><th>Type</th><th>Custom list to pick</th><th>Values</th></tr></thead><tbody>' +
      res.manualFields.map((m) =>
        `<tr><td><strong>${escapeHtml(m.fieldName)}</strong>${m.replaces ? ` <span class="muted">(next to "${escapeHtml(m.replaces)}")</span>` : ''}</td>` +
        `<td>${escapeHtml(m.type === 'multilist' ? 'Multi-Select List' : 'List')}</td>` +
        `<td>${escapeHtml(m.listName)}</td><td>${m.valueCount}</td></tr>`).join('') +
      '</tbody></table></div>';
  }
  if (res.replacementFields && res.replacementFields.length) {
    html += '<h3 style="font-size:14px;color:var(--teal);margin:12px 0 6px;">New fields next to existing ones</h3>' +
      '<table><thead><tr><th>Zephyr field</th><th>Values now go to</th><th>Existing field (kept)</th></tr></thead><tbody>' +
      res.replacementFields.map((f) =>
        `<tr><td>${escapeHtml(f.sourceName)}</td><td>${escapeHtml(f.name)} <span class="muted">(${escapeHtml(TYPE_LABEL[f.type] || f.type)}` +
        `${f.reused ? ', already existed' : ''})</span></td><td>${escapeHtml(f.replaces)} <span class="muted">(${escapeHtml(f.replacesType)})</span></td></tr>`).join('') +
      '</tbody></table>' +
      '<p class="muted">The product now has duplicate fields. Hide or retire the old ones in Administration → Custom Properties once you\'re happy.</p>';
  }
  if (res.valuesAdded.length) {
    html += '<h3 style="font-size:14px;color:var(--teal);margin:12px 0 6px;">Values added</h3>' +
      '<table><thead><tr><th>Property</th><th>Values</th></tr></thead><tbody>' +
      res.valuesAdded.map((v) =>
        `<tr><td>${escapeHtml(v.property)}</td><td>${escapeHtml(v.values.join(', '))}</td></tr>`).join('') +
      '</tbody></table>';
  }
  if (res.propertiesCreated.length) {
    html += '<h3 style="font-size:14px;color:var(--teal);margin:12px 0 6px;">Fields created</h3>' +
      '<table><thead><tr><th>Name</th><th>Type</th></tr></thead><tbody>' +
      res.propertiesCreated.map((p) =>
        `<tr><td>${escapeHtml(p.name)}</td><td>${escapeHtml(p.type)}</td></tr>`).join('') +
      '</tbody></table>';
  }
  if (res.componentsCreated && res.componentsCreated.length) {
    html += '<h3 style="font-size:14px;color:var(--teal);margin:12px 0 6px;">Components created</h3>' +
      `<p>${res.componentsCreated.map(escapeHtml).join(', ')}</p>`;
  }
  if (res.manualConversions && res.manualConversions.length) {
    const link = r.adminUrl
      ? `<a href="${escapeAttr(r.adminUrl)}" target="_blank" rel="noopener">Custom Properties admin page</a>`
      : '<strong>Administration → Custom Properties</strong>';
    html += '<div class="status warn" style="margin-top:10px;">' +
      `<strong>One manual step needed:</strong> ${res.manualConversions.map(escapeHtml).join(', ')} ` +
      `must be switched to <em>Multi-Select List</em> in Spira. The API can't change an existing ` +
      `field's type, so either open the ${link}, edit each field, set its type to Multi-Select List and re-parse, ` +
      `or pick <em>Multi-select (new field)</em> above to import into a new field instead. ` +
      `(The values have already been added.)<br>` +
      `<span class="muted">Note: switching to Multi-Select is effectively one-way — reverting to ` +
      `single-select later can lose multi-value data, so only convert if you're sure.</span></div>`;
  }
  if (res.warnings && res.warnings.length) {
    html += '<div class="status warn" style="margin-top:10px;">' +
      res.warnings.map(escapeHtml).join('<br>') + '</div>';
  }
  resultEl.innerHTML = html;
});

function escapeHtml(s) { return String(s).replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c])); }
function escapeAttr(s) { return String(s).replace(/"/g, '&quot;'); }

// Renders the full source→Spira property correspondence. Open by default: this
// is the "what maps to what" overview. An arrow shows each source field and the
// Spira property it lands on; unresolved rows are flagged.
function renderSourceMapping(rows) {
  const el = $('planSourceMapping');
  if (!el) return;
  if (!rows.length) { el.innerHTML = ''; return; }

  const body = '<table class="map-table"><thead><tr><th>Source field</th><th></th><th>Spira property</th><th>Notes</th></tr></thead><tbody>' +
    rows.map((r) => {
      const cls = r.resolved ? '' : 'map-warn';
      return `<tr><td><code>${escapeHtml(r.source)}</code></td>` +
        `<td class="muted">→</td>` +
        `<td class="${cls}">${escapeHtml(r.target)}</td>` +
        `<td class="muted">${escapeHtml(r.note || '')}</td></tr>`;
    }).join('') +
    '</tbody></table>';

  const unresolved = rows.filter((r) => !r.resolved).length;
  el.innerHTML =
    `<details class="boxout" open>` +
    `<summary>Source fields → Spira properties` +
    `<span class="sum-meta">${rows.length} field(s)${unresolved ? ` · ${unresolved} unmapped` : ''}</span></summary>` +
    `<div class="boxout-body">${body}</div></details>`;
}

// ── Per-field type choice ───────────────────────────────────────────────────
// One row per Zephyr custom field. For a field Spira doesn't have, the user
// picks the type it's created with. For an existing field, they can keep it or
// pick another type — which creates a NEW field, because Spira can't change a
// field's type. The choices are sent with Apply / Download as `fieldTypes`.
const TYPE_LABEL = { text: 'Free text', list: 'Select', multilist: 'Multi-select' };

function renderFieldChoices(choices) {
  if (!choices.length) return '';
  const rows = choices.map((c) => {
    const f = escapeAttr(c.sourceName);
    const typeName = escapeHtml(c.spiraTypeName || '');
    let inSpira;
    let control;
    let note = '';
    if (c.redirected) {
      inSpira = `${escapeHtml(c.spiraName)} <span class="muted">(${typeName}, replacement field)</span>`;
      control = `<span class="muted">${escapeHtml(TYPE_LABEL[c.spiraType] || c.spiraTypeName || '')}</span>`;
    } else if (c.spiraName) {
      inSpira = `${escapeHtml(c.spiraName)} <span class="muted">(${typeName})</span>`;
      const keep = TYPE_LABEL[c.spiraType] || c.spiraTypeName || 'existing type';
      control =
        `<select class="zType" data-field="${f}" data-existing="${escapeAttr(c.spiraType || '')}" ` +
        `data-base="${escapeAttr(c.spiraName)}" aria-label="Import ${f} as">` +
        `<option value="auto" selected>Keep: ${escapeHtml(keep)}</option>` +
        ['text', 'list', 'multilist']
          .filter((t) => t !== c.spiraType)
          .map((t) => `<option value="${t}" data-newname="${escapeAttr(c.replacementNames[t])}">${TYPE_LABEL[t]} (new field)</option>`)
          .join('') +
        '</select>';
      note = `<div class="zDupNote map-warn" data-field="${f}" style="display:none;margin-top:4px;"></div>`;
    } else {
      inSpira = '<span class="muted">not in Spira — will be created</span>';
      const auto = TYPE_LABEL[c.suggestedType] || c.suggestedType;
      control =
        `<select class="zType" data-field="${f}" aria-label="Import ${f} as">` +
        `<option value="auto" selected>Auto (${escapeHtml(auto)})</option>` +
        '<option value="text">Free text</option><option value="list">Select</option>' +
        '<option value="multilist">Multi-select</option></select>';
    }
    const multi = c.multiValuedInData ? ' <span class="muted">· several per test case</span>' : '';
    return `<tr><td>${escapeHtml(c.sourceName)}</td><td>${inSpira}</td>` +
      `<td>${c.valueCount}${multi}</td><td>${control}${note}</td></tr>`;
  }).join('');
  return '<table><thead><tr><th>Zephyr field</th><th>Spira field</th><th>Distinct values</th><th>Import as</th></tr></thead>' +
    `<tbody>${rows}</tbody></table>` +
    '<p class="muted" style="margin-top:6px;"><em>Free text</em> keeps values exactly as typed. <em>Select</em> and ' +
    '<em>Multi-select</em> give users a fixed list of values. Spira can\'t change the type of a field that already exists, ' +
    'so choosing a different type for one creates a <strong>new field</strong> next to it. ' +
    'Type changes are made by <em>Apply to Spira now</em>, not by the downloaded file.</p>';
}

// Explains, under the dropdown, what choosing another type for an existing field does.
function wireFieldChoices() {
  document.querySelectorAll('.zType[data-existing]').forEach((sel) => {
    sel.addEventListener('change', () => {
      const note = [...document.querySelectorAll('.zDupNote')].find((n) => n.dataset.field === sel.dataset.field);
      if (!note) return;
      if (sel.value === 'auto') { note.style.display = 'none'; note.textContent = ''; return; }
      const newName = sel.selectedOptions[0].dataset.newname;
      note.textContent =
        `Creates a new field "${newName}". The product will then have two similar fields: ` +
        `"${sel.dataset.base}" stays as it is, and values from this bundle go to "${newName}".`;
      note.style.display = 'block';
    });
  });
}

// Renders the field-mapping summary as a collapsed boxout. Each row is a source
// field and how it lines up with the Spira template (resolves, needs values,
// new field, or a manual fix like components). Empty → nothing shown.
function renderFieldMapping(rows) {
  const el = $('planFieldMapping');
  if (!rows.length) { el.innerHTML = ''; return; }

  const label = {
    'needs-values': 'needs values',
    'new-field': 'new field',
    'manual': 'manual fix',
    'duplicates': 'near-duplicates',
    'ok': 'resolves',
  };
  const body = '<table class="map-table"><thead><tr><th>Field</th><th>Status</th><th>Detail</th></tr></thead><tbody>' +
    rows.map((r) => {
      const cls = ['needs-values', 'manual', 'duplicates'].includes(r.status) ? 'map-warn' : '';
      const vals = r.values && r.values.length
        ? `<br><span class="muted">${escapeHtml(r.values.slice(0, 12).join(', '))}${r.values.length > 12 ? ` …(+${r.values.length - 12})` : ''}</span>`
        : '';
      return `<tr><td>${escapeHtml(r.field)}</td>` +
        `<td class="${cls}">${label[r.status] || r.status}</td>` +
        `<td>${escapeHtml(r.detail)}${vals}</td></tr>`;
    }).join('') +
    '</tbody></table>';

  const needsAttention = rows.filter((r) => r.status !== 'ok').length;
  el.innerHTML =
    `<details class="boxout">` +
    `<summary>Field mapping<span class="sum-meta">${needsAttention ? needsAttention + ' need attention' : 'all resolve'}</span></summary>` +
    `<div class="boxout-body">${body}` +
    `<p class="muted" style="margin-top:6px;">Priorities, statuses and steps that resolve cleanly aren't listed here — only fields needing a template change.</p>` +
    `</div></details>`;
}

// Priority/status values the Spira template doesn't have. The user picks a
// Spira value for each, or leaves it blank. Sent with the import as `lookups`.
const LOOKUP_LABEL = { priority: 'Priority', status: 'Status' };

function renderLookupChoices(lc) {
  const el = $('planLookups');
  const unmatched = (lc && lc.unmatched) || {};
  const rows = ['priority', 'status'].flatMap((kind) => (unmatched[kind] || []).map((u) => {
    const opts = ((lc.options || {})[kind] || [])
      .map((o) => `<option value="${o.id}">${escapeHtml(o.name)}</option>`).join('');
    return `<tr><td>${LOOKUP_LABEL[kind]}</td><td>${escapeHtml(u.source)}</td><td>${u.count}</td>` +
      `<td><select class="zLookup" data-kind="${kind}" data-source="${escapeAttr(u.source)}" ` +
      `aria-label="${LOOKUP_LABEL[kind]} for ${escapeAttr(u.source)}">` +
      `<option value="" selected>Leave blank</option>${opts}</select></td></tr>`;
  }));
  if (!rows.length) { el.innerHTML = ''; return; }
  el.innerHTML =
    `<div class="status warn" style="margin-top:8px;">` +
    `<strong>Some Zephyr values aren't in this product's template.</strong> ` +
    `Choose a Spira value for each, or leave it blank. To keep the Zephyr name instead, add it in ` +
    `Spira's template administration, then parse again.` +
    `<table style="margin-top:6px;"><thead><tr><th>Field</th><th>Zephyr value</th><th>Test cases</th><th>Import as</th></tr></thead>` +
    `<tbody>${rows.join('')}</tbody></table></div>`;
}

function chosenLookups() {
  const out = {};
  document.querySelectorAll('.zLookup').forEach((sel) => {
    if (!sel.value) return;
    (out[sel.dataset.kind] = out[sel.dataset.kind] || {})[sel.dataset.source] = Number(sel.value);
  });
  return out;
}

// Wording for test cases / Test Sets that already exist in the product.
function duplicatesHtml(dup, wouldSkip) {
  if (!dup) return '';
  let html = '';
  if (dup.nothingToDo) {
    return `<br><strong>This bundle looks already imported into product ${dup.productId}; nothing to do.</strong>`;
  }
  if (dup.skippedCount) {
    html += `<br>${dup.skippedCount} test case(s) already exist in this product and ${wouldSkip ? 'would be' : 'were'} skipped`;
    if (dup.sample && dup.sample.length) {
      html += `<br><span class="muted">${dup.sample.map(escapeHtml).join('<br>')}</span>`;
    }
  }
  if (dup.testSetsSkipped && dup.testSetsSkipped.length) {
    html += `<br>${dup.testSetsSkipped.length} test set(s) already exist in this product and ${wouldSkip ? 'would be' : 'were'} skipped: ` +
      dup.testSetsSkipped.map(escapeHtml).join(', ');
  }
  return html;
}

function renderPlan(plan, opts) {
  opts = opts || {};
  $('planCard').classList.remove('hidden');

  // Zephyr provisioner section — only when the bundle references template gaps.
  const zp = $('zephyrProvisioner');
  const choices = plan.fieldChoices || [];
  // Shown whenever there's something to decide: custom field types, or template gaps.
  if (opts.hasGaps || choices.length || (plan.missingComponents || []).length) { zp.classList.remove('hidden'); }
  else { zp.classList.add('hidden'); $('zProvResult').innerHTML = ''; }
  $('zProvFields').innerHTML = renderFieldChoices(choices);
  wireFieldChoices();
  const vKind = plan.validationErrors > 0 ? 'err' : 'ok';
  const extras = [];
  if (typeof plan.inlineImages === 'number') extras.push(`${plan.inlineImages} inline images`);
  if (typeof plan.transformErrors === 'number' && plan.transformErrors > 0) extras.push(`${plan.transformErrors} transform errors`);
  $('planSummary').innerHTML =
    `<div class="status ${vKind}">` +
    `${plan.testCaseCount} test cases, ${plan.stepCount} steps${extras.length ? ', ' + extras.join(', ') : ''}. ` +
    `Validation: ${plan.validationErrors} errors, ${plan.validationWarnings} warnings.` +
    (plan.warnings && plan.warnings.length ? `<br><span class="muted">${plan.warnings.length} resolution warning(s)</span>` : '') +
    `</div>`;

  // Test cases already in this product are skipped on import (matched by [Source: KEY]).
  if (plan.duplicates && (plan.duplicates.skippedCount || (plan.duplicates.testSetsSkipped || []).length)) {
    $('planSummary').innerHTML +=
      `<div class="status warn" style="margin-top:8px;">${duplicatesHtml(plan.duplicates, true).replace(/^<br>/, '')}</div>`;
  }

  // Missing components can't be auto-provisioned — the admin must add them to
  // the Spira Components field manually. Call this out prominently.
  if (plan.missingComponents && plan.missingComponents.length) {
    $('planSummary').innerHTML +=
      `<div class="status warn" style="margin-top:8px;">` +
      `<strong>${plan.missingComponents.length} component(s) aren't in this product's Components list:</strong> ` +
      `${plan.missingComponents.map(escapeHtml).join(', ')}.<br>` +
      `<span class="muted">Use <em>Apply to Spira now</em> below to create them, or add them under ` +
      `Administration → Components, then re-parse so they resolve.</span></div>`;
  }

  renderLookupChoices(plan.lookupChoices);

  // Source → Spira property correspondence for the whole bundle.
  renderSourceMapping(plan.sourceMapping || []);

  // Field mapping: how source fields line up with the Spira template. Shown as a
  // collapsible boxout (collapsed) so the detail is there without crowding the plan.
  renderFieldMapping(plan.fieldMapping || []);

  // A bundle may define several test sets (one per Zephyr cycle). Fall back to
  // the single `testSet` for older server responses. Each is a collapsible
  // boxout, collapsed by default so a long member list doesn't dominate the plan.
  const testSets = plan.testSets || (plan.testSet ? [plan.testSet] : []);
  if (testSets.length) {
    const heading = testSets.length > 1
      ? `<p class="muted" style="margin:12px 0 4px;">${testSets.length} test sets will be created:</p>`
      : '';
    $('planTestSet').innerHTML = heading + testSets.map((ts) => {
      const items = ts.members.map((k) => `<li>${escapeHtml(k)}</li>`).join('');
      const from = (ts.deferredProjects || []).join(', ');
      const skipNote = ts.skipped
        ? ` <span class="map-warn">${ts.skipped} to link later</span>`
        : '';
      const deferNote = ts.skipped
        ? `<p class="map-warn" style="margin:8px 0 0;">${ts.skipped} member(s) are test cases from ` +
          `${from ? escapeHtml(from) : 'another project'}, which aren't in this import. They are saved in a link plan and ` +
          `linked automatically once those test cases are imported into this product.</p>`
        : '';
      return `<details class="boxout">` +
        `<summary>Test Set: ${escapeHtml(ts.name)}` +
        `<span class="sum-meta">${ts.members.length} member(s)${skipNote ? ' · ' + skipNote : ''}</span></summary>` +
        `<div class="boxout-body">` +
        `<span class="muted">Folder: ${escapeHtml(ts.folder)}</span>${deferNote}` +
        `<ol class="member-order">${items}</ol></div></details>`;
    }).join('');
  } else {
    $('planTestSet').innerHTML = '';
  }

  // Test case table count shown on the (collapsed-by-default) boxout summary.
  if ($('planTableCount')) $('planTableCount').textContent = `${plan.testCases.length} case(s)`;
  if ($('planTableBox')) $('planTableBox').open = false;

  // Header differs: Zephyr has a Key column, Excel does not.
  const hasKey = plan.testCases.some((tc) => tc.key !== undefined);
  const thead = $('planTable').querySelector('thead');
  thead.innerHTML = hasKey
    ? '<tr><th>Key</th><th>Name</th><th>Folder</th><th>Steps</th></tr>'
    : '<tr><th>Name</th><th>Folder</th><th>Steps</th></tr>';
  const tbody = $('planTable').querySelector('tbody');
  tbody.innerHTML = plan.testCases.map((tc) =>
    hasKey
      ? `<tr><td>${escapeHtml(tc.key || '')}</td><td>${escapeHtml(tc.name)}</td><td>${escapeHtml(tc.folder)}</td><td>${tc.steps}</td></tr>`
      : `<tr><td>${escapeHtml(tc.name)}</td><td>${escapeHtml(tc.folder)}</td><td>${tc.steps}</td></tr>`
  ).join('');
}

// ── Import (SSE) ────────────────────────────────────────────────────────────
function runImport(dryRun) {
  $('progressCard').classList.remove('hidden');
  $('progressBar').style.width = '0';
  $('log').textContent = '';
  $('resultSummary').innerHTML = '';
  $('importBtn').disabled = true;
  $('dryRunBtn').disabled = true;

  const logLine = (s) => { const l = $('log'); l.textContent += s + '\n'; l.scrollTop = l.scrollHeight; };
  const lookups = encodeURIComponent(JSON.stringify(chosenLookups()));
  const es = new EventSource(`/api/import?dryRun=${dryRun}&lookups=${lookups}`);

  es.addEventListener('phase', (e) => logLine('» ' + JSON.parse(e.data).message));
  es.addEventListener('progress', (e) => {
    const d = JSON.parse(e.data);
    $('progressBar').style.width = `${Math.round((d.current / d.total) * 100)}%`;
    $('progressText').textContent = `[${d.current}/${d.total}] ${d.item}`;
    logLine(`  ${d.current}/${d.total}  ${d.item}`);
  });
  es.addEventListener('complete', (e) => {
    const d = JSON.parse(e.data);
    $('progressBar').style.width = '100%';
    let html = `<div class="status ${d.failureCount ? 'warn' : 'ok'}">` +
      `${d.dryRun ? 'DRY RUN — ' : ''}${d.successCount}/${d.totalAttempted} test cases, ` +
      `${d.foldersCreated} folders, ${(d.durationMs / 1000).toFixed(1)}s.`;
    html += duplicatesHtml(d.duplicates, d.dryRun);
    const doneSets = d.testSets || (d.testSet ? [d.testSet] : []);
    for (const ts of doneSets) {
      html += `<br>Test Set "${escapeHtml(ts.name)}": ${ts.membersAdded} members` +
        (ts.ordered ? ' (ordered)' : '') +
        (ts.membersSkipped ? `, ${ts.membersSkipped} to link later` : '') +
        (ts.error ? ` — ERROR: ${escapeHtml(ts.error)}` : '');
    }
    // What happened to members whose test case isn't in this import yet.
    const lk = d.linking;
    if (lk) {
      const count = (xs) => (xs || []).reduce((n, x) => n + x.count, 0);
      if (lk.error) {
        html += `<br><span class="map-warn">Link plan could not be checked: ${escapeHtml(lk.error)}</span>`;
      } else if (lk.preview) {
        const n = count(lk.deferred);
        if (n) html += `<br><span class="map-warn">${n} test set member(s) belong to test cases not in this import; ` +
          'a real import saves them to a link plan and links them once those test cases exist.</span>';
      } else {
        const linked = count(lk.linked);
        const deferredNow = count(lk.deferred);
        if (linked) html += `<br>Linked ${linked} test set member(s) to test cases already in this product.`;
        if (lk.pendingTotal) {
          html += `<br><span class="map-warn">${lk.pendingTotal} member(s) still waiting for their test case` +
            `${deferredNow ? ' (saved to the link plan)' : ''} — they'll be linked automatically after the next import.</span>`;
        }
        if (lk.errors && lk.errors.length) html += `<br><span class="map-warn">${lk.errors.map(escapeHtml).join('<br>')}</span>`;
      }
    }
    if (d.attachments) html += `<br>Attachments: ${d.attachments.uploaded} uploaded, ${d.attachments.skipped} skipped, ${d.attachments.failed} failed`;
    html += '</div>';
    if (d.failures && d.failures.length) {
      html += '<table><thead><tr><th>Row</th><th>Name</th><th>Error</th></tr></thead><tbody>' +
        d.failures.map((f) => `<tr><td>${f.sourceRowIndex}</td><td>${escapeHtml(f.testCaseName)}</td><td>${escapeHtml(f.error)}</td></tr>`).join('') +
        '</tbody></table>';
    }
    // Post-run action bar.
    // After a DRY RUN the next step is the real import (primary, left); secondary
    // actions sit to the right. After a REAL import there's no import left to do.
    lastResult = { source: selectedFile, sheet: selectedSheet, finishedAt: new Date().toISOString(), result: d };
    const leftAction = d.dryRun
      ? '<button class="primary" id="proceedImportBtn">Import to Spira</button>'
      : '';
    const rightActions =
      '<button class="ghost" id="newImportBtn">Start new import</button>' +
      (d.dryRun ? '' : '<button class="ghost" id="saveReportBtn" style="margin-left:8px;">Download report</button>');
    html += `<div style="margin-top:14px;display:flex;align-items:center;">` +
      `<div>${leftAction}</div>` +
      `<div style="margin-left:auto;">${rightActions}</div>` +
      `</div>`;
    $('resultSummary').innerHTML = html;
    logLine('✓ done');
    es.close();
    // The import may have added to, or completed, the link plan.
    if (!d.dryRun) refreshLinkPlan();
    $('importBtn').disabled = false;
    $('dryRunBtn').disabled = false;

    const proceedBtn = $('proceedImportBtn');
    if (proceedBtn) proceedBtn.addEventListener('click', () => runImport(false));
    const newBtn = $('newImportBtn');
    if (newBtn) newBtn.addEventListener('click', resetImport);
    const saveBtn = $('saveReportBtn');
    if (saveBtn) saveBtn.addEventListener('click', downloadReport);
  });
  es.addEventListener('error', (e) => {
    let msg = 'Stream error';
    try { msg = JSON.parse(e.data).message; } catch {}
    $('resultSummary').innerHTML = `<div class="status err">${escapeHtml(msg)}</div>`;
    es.close();
    $('importBtn').disabled = false;
    $('dryRunBtn').disabled = false;
  });
}

let lastResult = null;

function downloadReport() {
  if (!lastResult) return;
  const blob = new Blob([JSON.stringify(lastResult, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  const stamp = lastResult.finishedAt.replace(/[:.]/g, '-');
  a.href = url;
  a.download = `import-report-${stamp}.json`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

/** Resets the Import tab to a clean state for a fresh import. */
function resetImport() {
  selectedFile = null;
  selectedFormat = null;
  selectedSheet = null;
  lastResult = null;
  document.querySelectorAll('.file-item').forEach((i) => i.classList.remove('selected'));
  $('parseBtn').disabled = true;
  $('fileInput').value = '';
  $('parseStatus').innerHTML = '';
  $('mappingStatus').innerHTML = '';
  $('valueSuggestions').innerHTML = '';
  $('mappingNotes').innerHTML = '';
  $('feedbackText').value = '';
  $('feedbackBox').classList.add('hidden');
  $('zProvResult').innerHTML = '';
  $('zProvFields').innerHTML = '';
  $('resultSummary').innerHTML = '';
  $('log').textContent = '';
  $('progressBar').style.width = '0';
  $('progressText').textContent = '';
  hideFrom('sheetCard', 'mappingCard', 'planCard', 'progressCard');
  refreshFiles();
  window.scrollTo({ top: 0, behavior: 'smooth' });
}

$('dryRunBtn').addEventListener('click', () => runImport(true));
$('importBtn').addEventListener('click', () => runImport(false));

loadSettings();
