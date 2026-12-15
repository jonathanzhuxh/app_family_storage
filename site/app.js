import { clearSession, readSession } from '/family/session.js?v=3';
import { accessPath } from '/family/routes.js?v=1';
import { deriveFamilyTokenKey, loadFamilyWriteToken, maskWriteToken } from '/family/write-token.js?v=1';
import {
  FamilyGitHubStore,
  hydrateStorageDb,
  loadSqlJs,
  parseJsonl,
  queryRows,
} from '/family/family-db.js?v=3';

const archiveBase = new URL('../', import.meta.url);
const authGate = document.getElementById('authGate');
const storageApp = document.getElementById('storageApp');
const statusToast = document.getElementById('statusToast');
const syncPill = document.getElementById('syncPill');
const tokenStatus = document.getElementById('tokenStatus');
const memberBadge = document.getElementById('memberBadge');

const DEFAULT_CATEGORIES = ['纸品', '清洁', '洗护', '母婴', '宠物', '饮品'];

let items = [];
let categories = [];
let activeTab = 'inventory';
let selectedCategory = '';
let searchQuery = '';
let cachedPat = '';
let currentMember = 'Z';
let familyStore = null;
let sqlJs = null;
let sqliteDb = null;
let storageConfig = { version: 1, categories: [] };
let storageEvents = [];
let pendingEvents = [];
let standaloneLock = null;
let toastTimer = null;
let syncInFlight = false;
let syncQueued = false;
let syncDebounceTimer = null;

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function showToast(msg, kind = 'info') {
  if (!statusToast) return;
  statusToast.textContent = msg;
  statusToast.className = 'status-toast' + (kind === 'ok' ? ' is-ok' : kind === 'error' ? ' is-error' : '');
  statusToast.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => statusToast.classList.add('hidden'), kind === 'error' ? 6000 : 3200);
}

function normalizeCategoryName(val) {
  return String(val ?? '')
    .replace(/\|/g, '／')
    .replace(/\r?\n/g, ' ')
    .trim()
    .slice(0, 30);
}

function parseNonNegInt(val, fallback) {
  if (val === '' || val === null || val === undefined) return fallback;
  const n = Number(val);
  return Number.isFinite(n) ? Math.max(0, Math.floor(n)) : fallback;
}

function normalizeItem(it, idx = 0) {
  return {
    id: String(it?.id || `item-${String(idx + 1).padStart(2, '0')}`),
    name: String(it?.name || '未命名物品').trim(),
    category: normalizeCategoryName(it?.category) || '日用',
    qty: parseNonNegInt(it?.qty ?? it?.stock, 0),
    qtyDetail: String(it?.qtyDetail ?? it?.stock_note ?? '').trim().slice(0, 80),
    openedQty: parseNonNegInt(it?.openedQty ?? it?.opened, 0),
    openedDetail: String(it?.openedDetail ?? it?.opened_note ?? '').trim().slice(0, 80),
    unit: String(it?.unit || '件').trim(),
    minQty: parseNonNegInt(it?.minQty ?? it?.low_threshold, 1),
    note: String(it?.note || '').trim(),
  };
}

function itemToEvent(it, op = 'upsert') {
  const nowIso = new Date().toISOString();
  if (op === 'delete') {
    return {
      entity: 'item',
      id: it.id,
      op: 'delete',
      updated_at: nowIso,
      updated_by: currentMember,
    };
  }
  return {
    entity: 'item',
    id: it.id,
    op: 'upsert',
    updated_at: nowIso,
    updated_by: currentMember,
    data: {
      name: it.name,
      category: it.category,
      stock: Number(it.qty || 0),
      stock_note: it.qtyDetail || '',
      opened: Number(it.openedQty || 0),
      opened_note: it.openedDetail || '',
      unit: it.unit || '件',
      low_threshold: Number(it.minQty ?? 1),
      note: it.note || '',
    },
  };
}

function categoriesToEvent(catList) {
  return {
    entity: 'categories',
    id: 'categories',
    op: 'upsert',
    updated_at: new Date().toISOString(),
    updated_by: currentMember,
    data: { categories: [...catList] },
  };
}

function buildCategoryList(explicitCategories, itemList) {
  const next = [];
  if (Array.isArray(explicitCategories)) {
    for (const raw of explicitCategories) {
      const name = normalizeCategoryName(raw);
      if (name && !next.includes(name)) next.push(name);
    }
  }
  for (const it of itemList) {
    const name = normalizeCategoryName(it.category);
    if (name && !next.includes(name)) next.push(name);
  }
  if (!Array.isArray(explicitCategories) && next.length === 0) {
    return [...DEFAULT_CATEGORIES];
  }
  return next;
}

function countItemsInCategory(cat) {
  return items.filter((it) => it.category === cat).length;
}

function rehydrateFromEvents() {
  if (!sqlJs) return;
  if (sqliteDb) {
    try { sqliteDb.close(); } catch {}
  }
  sqliteDb = hydrateStorageDb(sqlJs, storageConfig, storageEvents);
  const catRows = queryRows(sqliteDb, 'SELECT name FROM storage_categories ORDER BY sort_order ASC, name ASC');
  const itemRows = queryRows(sqliteDb, 'SELECT * FROM storage_items ORDER BY category ASC, name ASC');
  items = itemRows.map((row, idx) => normalizeItem(row, idx));
  categories = buildCategoryList(catRows.map((r) => r.name), items);
}

function updateSyncBadge(statusText = '') {
  const hasPat = Boolean(cachedPat);
  if (syncPill) {
    syncPill.textContent = statusText || (hasPat ? '已连 meta_family' : '未配置令牌');
    syncPill.classList.toggle('connected', hasPat);
  }
  if (tokenStatus) {
    tokenStatus.textContent = hasPat
      ? `✓ 已启用家庭回写令牌（${maskWriteToken(cachedPat)}），库存变动将自动同步到 meta_family（成员 ${currentMember} 分片）`
      : '未配置 meta_family 回写令牌（请前往家庭空间「账号与同步设置」配置一次，全家庭应用自动共享）';
    tokenStatus.classList.toggle('ok', hasPat);
  }
}

function sanitizeCell(val) {
  return String(val ?? '').replace(/\|/g, '／').replace(/\r?\n/g, ' ').trim();
}

function formatYamlScalar(val) {
  const s = sanitizeCell(val);
  if (/[:#[\]{},&*!?|>'"%@`]|^-/.test(s)) return JSON.stringify(s);
  return s;
}

function serializeInventoryMarkdown(list, catList = categories) {
  const today = new Date().toISOString().slice(0, 10);
  const mergedCats = buildCategoryList(catList, list);
  const catLines = mergedCats.length
    ? ['categories:', ...mergedCats.map((c) => `  - ${formatYamlScalar(c)}`)]
    : ['categories: []'];
  const header = [
    '---',
    'title: 家庭日用品库存清单',
    `updated: ${today}`,
    ...catLines,
    '---',
    '',
    '# 家庭日用品库存清单',
    '',
    '> 导出自 **Family Storage**（`meta_family` SQLite 账本）。',
    '',
    '| ID | 物品名称 | 分类 | 库存 | 库存补充 | 拆封 | 拆封补充 | 单位 | 低库存阈值 | 备注 |',
    '| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |',
  ];
  const rows = list.map((it) =>
    `| ${sanitizeCell(it.id)} | ${sanitizeCell(it.name)} | ${sanitizeCell(it.category)} | ${parseNonNegInt(it.qty, 0)} | ${sanitizeCell(it.qtyDetail)} | ${parseNonNegInt(it.openedQty, 0)} | ${sanitizeCell(it.openedDetail)} | ${sanitizeCell(it.unit)} | ${parseNonNegInt(it.minQty, 0)} | ${sanitizeCell(it.note)} |`,
  );
  return [...header, ...rows, ''].join('\n');
}

function upsertItemInSqlite(item, ev) {
  if (!sqliteDb) return;
  try {
    sqliteDb.run(
      'UPDATE storage_items SET stock = ?, stock_note = ?, opened = ?, opened_note = ?, updated_at = ?, updated_by = ? WHERE id = ?',
      [
        Number(item.qty || 0),
        item.qtyDetail || '',
        Number(item.openedQty || 0),
        item.openedDetail || '',
        ev?.updated_at || new Date().toISOString(),
        ev?.updated_by || currentMember,
        item.id,
      ],
    );
  } catch {
    rehydrateFromEvents();
  }
}

function scheduleDebouncedFlush(delayMs = 450) {
  clearTimeout(syncDebounceTimer);
  updateSyncBadge('待同步…');
  syncDebounceTimer = setTimeout(() => {
    syncDebounceTimer = null;
    flushEventsToMetaFamily({ silent: true });
  }, delayMs);
}

async function flushEventsToMetaFamily({ silent = false } = {}) {
  clearTimeout(syncDebounceTimer);
  syncDebounceTimer = null;
  if (!familyStore || !pendingEvents.length) return;
  if (syncInFlight) {
    syncQueued = true;
    return;
  }
  syncInFlight = true;
  const batch = pendingEvents.splice(0, pendingEvents.length);
  updateSyncBadge('同步中…');
  if (!silent) showToast('正在同步到 meta_family…');
  try {
    const shardPath = `storage/events/items.${currentMember}.jsonl`;
    await familyStore.upsertShardEvents(
      shardPath,
      batch,
      `chore(storage): ${currentMember} sync ${batch.length} inventory event(s)`,
      (r) => `${r.entity}:${r.id}`,
    );
    updateSyncBadge('已连 meta_family');
    showToast('已同步到 meta_family', 'ok');
  } catch (err) {
    pendingEvents.unshift(...batch);
    updateSyncBadge('同步失败');
    showToast(err?.message || '同步到 meta_family 失败，请点击同步重试', 'error');
  } finally {
    syncInFlight = false;
    if (syncQueued || pendingEvents.length) {
      syncQueued = false;
      flushEventsToMetaFamily({ silent: true });
    }
  }
}

async function loadFromCacheFirst() {
  if (!familyStore) return false;
  const cached = await familyStore.readCachedPrefix('storage/');
  if (!cached.length) return false;
  try {
    const cfgFile = cached.find((f) => f.path === 'storage/config.json');
    if (cfgFile) storageConfig = JSON.parse(cfgFile.text);
    const evs = [];
    for (const f of cached) {
      if (f.path.startsWith('storage/events/') && f.path.endsWith('.jsonl')) {
        evs.push(...parseJsonl(f.text, f.path));
      }
    }
    storageEvents = evs;
    rehydrateFromEvents();
    return true;
  } catch {
    return false;
  }
}

async function syncFromRemote({ silent = false } = {}) {
  if (!familyStore) return;
  updateSyncBadge('拉取中…');
  try {
    const [cfgFile, events] = await Promise.all([
      familyStore.readFile('storage/config.json'),
      familyStore.loadDomainShards('storage/events'),
    ]);
    if (cfgFile) storageConfig = JSON.parse(cfgFile.text);
    storageEvents = events;
    rehydrateFromEvents();
    renderAll();
    updateSyncBadge('已连 meta_family');
    if (!silent) showToast('已从 meta_family 拉取最新库存', 'ok');
  } catch (err) {
    updateSyncBadge('拉取失败');
    if (!silent) showToast(err?.message || '拉取最新库存失败', 'error');
  }
}

function enqueueAndSync(newEvents, toastMsg) {
  if (Array.isArray(newEvents) && newEvents.length) {
    storageEvents.push(...newEvents);
    pendingEvents.push(...newEvents);
    rehydrateFromEvents();
  }
  renderAll();
  if (familyStore) {
    flushEventsToMetaFamily();
  } else if (toastMsg) {
    showToast(toastMsg, 'ok');
  }
}

function getTotalQty(it) {
  return parseNonNegInt(it?.qty, 0) + parseNonNegInt(it?.openedQty, 0);
}

function isLowStock(it) {
  const minQty = Number(it?.minQty);
  return Number.isFinite(minQty) && minQty > 0 && getTotalQty(it) <= minQty;
}

function getLowStockItems() {
  return items.filter(isLowStock);
}

function isNoRestock(it) {
  return parseNonNegInt(it?.minQty, 1) === 0;
}

function getNoRestockItems() {
  return items.filter(isNoRestock);
}

function addCategory(rawName) {
  const name = normalizeCategoryName(rawName);
  if (!name) {
    showToast('请输入分类名称', 'error');
    return '';
  }
  if (categories.includes(name)) {
    showToast(`分类「${name}」已存在`);
    return name;
  }
  const nextCats = [...categories, name];
  enqueueAndSync([categoriesToEvent(nextCats)], `已新增分类「${name}」`);
  return name;
}

function deleteCategory(cat) {
  const count = countItemsInCategory(cat);
  if (count > 0) {
    showToast(`「${cat}」下仍有 ${count} 件物品，请先移走或删除物品后再删除该分类`, 'error');
    return false;
  }
  if (!window.confirm(`确认删除分类「${cat}」？`)) return false;
  const nextCats = categories.filter((c) => c !== cat);
  if (selectedCategory === cat) selectedCategory = '';
  enqueueAndSync([categoriesToEvent(nextCats)], `已删除分类「${cat}」`);
  return true;
}

function deleteItem(id) {
  const target = items.find((x) => x.id === id);
  if (!target || !window.confirm(`确认删除「${target.name}」？`)) return;
  enqueueAndSync([itemToEvent(target, 'delete')], `已删除「${target.name}」`);
}

function renderFilters() {
  const catRoot = document.getElementById('categoryFilters');
  if (selectedCategory && !categories.includes(selectedCategory)) {
    selectedCategory = '';
  }
  if (!catRoot) return;

  const pills = [
    `<button type="button" class="filter-pill${selectedCategory === '' ? ' active' : ''}" data-cat="">全部分类</button>`,
    ...categories.map(
      (cat) =>
        `<button type="button" class="filter-pill${selectedCategory === cat ? ' active' : ''}" data-cat="${escapeHtml(cat)}">${escapeHtml(cat)}</button>`,
    ),
  ];
  catRoot.innerHTML = pills.join('');
  catRoot.querySelectorAll('[data-cat]').forEach((btn) => {
    btn.addEventListener('click', () => {
      selectedCategory = btn.dataset.cat;
      renderAll();
    });
  });
}

function renderCategorySelect(preferred = '') {
  const selectEl = document.getElementById('fieldCategory');
  if (!selectEl) return;
  const optionList = [...categories];
  if (preferred && !optionList.includes(preferred)) optionList.push(preferred);

  if (!optionList.length) {
    selectEl.innerHTML = '<option value="">请先新增分类</option>';
    selectEl.value = '';
    return;
  }

  selectEl.innerHTML = optionList
    .map((c) => `<option value="${escapeHtml(c)}">${escapeHtml(c)}</option>`)
    .join('');

  if (preferred && optionList.includes(preferred)) {
    selectEl.value = preferred;
  } else if (selectedCategory && optionList.includes(selectedCategory)) {
    selectEl.value = selectedCategory;
  } else {
    selectEl.value = optionList[0];
  }
}

function renderCategoryManageList() {
  const listEl = document.getElementById('categoryManageList');
  if (!listEl) return;

  if (!categories.length) {
    listEl.innerHTML = '<li class="empty-state">暂无分类，请在上方输入名称新增。</li>';
    return;
  }

  listEl.innerHTML = categories
    .map((cat) => {
      const count = countItemsInCategory(cat);
      return `
        <li class="category-manage-row">
          <div class="category-manage-meta">
            <span class="category-manage-name">${escapeHtml(cat)}</span>
            <span class="category-count">${count} 件物品</span>
          </div>
          <button type="button" class="btn-danger btn-compact${count > 0 ? ' is-blocked' : ''}" data-del-cat="${escapeHtml(cat)}" aria-label="删除分类 ${escapeHtml(cat)}">删除</button>
        </li>
      `;
    })
    .join('');

  listEl.querySelectorAll('[data-del-cat]').forEach((btn) => {
    btn.addEventListener('click', () => deleteCategory(btn.dataset.delCat));
  });
}

function matchesSearch(it, q) {
  if (!q) return true;
  const hay = `${it.name} ${it.category} ${it.qtyDetail} ${it.openedDetail} ${it.note}`.toLowerCase();
  return hay.includes(q);
}

function renderItemGrid(listEl, list, emptyMsg) {
  if (!listEl) return;
  if (!list.length) {
    listEl.innerHTML = `<div class="empty-state">${escapeHtml(emptyMsg)}</div>`;
    return;
  }

  listEl.innerHTML = list
    .map((it) => {
      const isLow = isLowStock(it);
      const minText = it.minQty > 0 ? `总阈值 ${escapeHtml(it.minQty)}` : '不补货';
      return `
        <article class="item-card${isLow ? ' is-low' : ''}" data-item-id="${escapeHtml(it.id)}">
          <div class="item-top">
            <div>
              <h2 class="item-name">${escapeHtml(it.name)}</h2>
              <div class="item-badges">
                <span class="badge badge-cat">${escapeHtml(it.category)}</span>
                ${isLow ? '<span class="badge badge-low">低库存</span>' : ''}
              </div>
            </div>
            <div class="item-actions">
              <button type="button" class="edit-link-btn" data-edit="${escapeHtml(it.id)}">编辑</button>
              <button type="button" class="delete-link-btn" data-delete="${escapeHtml(it.id)}" aria-label="删除 ${escapeHtml(it.name)}">删除</button>
            </div>
          </div>
          ${it.note ? `<p class="item-note">${escapeHtml(it.note)}</p>` : ''}
          <div class="item-controls">
            <div class="qty-block">
              <div class="qty-row">
                <div class="qty-row-label">
                  <span class="qty-row-title">库存</span>
                  <span class="qty-row-sub">${minText}</span>
                </div>
                <div class="qty-stepper">
                  <button type="button" class="step-btn" data-field="qty" data-delta="-1" data-id="${escapeHtml(it.id)}" aria-label="减少库存"${it.qty <= 0 ? ' disabled' : ''}>−</button>
                  <div class="qty-readout" data-readout="qty">${escapeHtml(it.qty)} <span class="qty-unit">${escapeHtml(it.unit)}</span></div>
                  <button type="button" class="step-btn" data-field="qty" data-delta="1" data-id="${escapeHtml(it.id)}" aria-label="增加库存">+</button>
                </div>
              </div>
              <input type="text" class="qty-detail-input" data-detail-field="qtyDetail" data-id="${escapeHtml(it.id)}" value="${escapeHtml(it.qtyDetail)}" placeholder="库存补充（选填，如：30粒/板）" maxlength="80" aria-label="${escapeHtml(it.name)} 库存补充">
            </div>
            <div class="qty-block">
              <div class="qty-row">
                <div class="qty-row-label">
                  <span class="qty-row-title">拆封</span>
                  <span class="qty-row-sub">在用</span>
                </div>
                <div class="qty-stepper">
                  <button type="button" class="step-btn" data-field="openedQty" data-delta="-1" data-id="${escapeHtml(it.id)}" aria-label="减少拆封"${it.openedQty <= 0 ? ' disabled' : ''}>−</button>
                  <div class="qty-readout" data-readout="openedQty">${escapeHtml(it.openedQty)} <span class="qty-unit">${escapeHtml(it.unit)}</span></div>
                  <button type="button" class="step-btn" data-field="openedQty" data-delta="1" data-id="${escapeHtml(it.id)}" aria-label="增加拆封">+</button>
                </div>
              </div>
              <input type="text" class="qty-detail-input" data-detail-field="openedDetail" data-id="${escapeHtml(it.id)}" value="${escapeHtml(it.openedDetail)}" placeholder="拆封补充（选填，如：剩12粒）" maxlength="80" aria-label="${escapeHtml(it.name)} 拆封补充">
            </div>
          </div>
        </article>
      `;
    })
    .join('');

  listEl.querySelectorAll('[data-delta]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const item = items.find((x) => x.id === btn.dataset.id);
      if (!item) return;
      const field = btn.dataset.field === 'openedQty' ? 'openedQty' : 'qty';
      const current = parseNonNegInt(item[field], 0);
      const next = Math.max(0, current + Number(btn.dataset.delta));
      if (next === current) return;
      item[field] = next;
      updateItemCardDom(item);
      const ev = itemToEvent(item, 'upsert');
      storageEvents.push(ev);
      pendingEvents.push(ev);
      upsertItemInSqlite(item, ev);
      const statsEl = document.getElementById('inventoryStats');
      if (statsEl) {
        statsEl.textContent = `共 ${items.length} 种日用品 · ${categories.length} 个分类 · ${getLowStockItems().length} 项低库存待补货`;
      }
      renderRestock();
      if (familyStore) {
        scheduleDebouncedFlush(450);
      } else {
        const label = field === 'openedQty' ? '拆封' : '库存';
        showToast(`已更新「${item.name}」${label}为 ${next} ${item.unit}`, 'ok');
      }
    });
  });

  listEl.querySelectorAll('[data-detail-field]').forEach((input) => {
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        input.blur();
      }
    });
    input.addEventListener('change', () => {
      const item = items.find((x) => x.id === input.dataset.id);
      if (!item) return;
      const field = input.dataset.detailField === 'openedDetail' ? 'openedDetail' : 'qtyDetail';
      const next = input.value.trim().slice(0, 80);
      if (next === (item[field] || '')) return;
      item[field] = next;
      input.value = next;
      const label = field === 'openedDetail' ? '拆封补充' : '库存补充';
      const ev = itemToEvent(item, 'upsert');
      storageEvents.push(ev);
      pendingEvents.push(ev);
      upsertItemInSqlite(item, ev);
      renderRestock();
      if (listEl.id === 'inventoryList') renderNoRestock();
      else renderInventory();
      if (familyStore) {
        scheduleDebouncedFlush(450);
      } else {
        showToast(`已保存「${item.name}」${label}`, 'ok');
      }
    });
  });

  listEl.querySelectorAll('[data-edit]').forEach((btn) => {
    btn.addEventListener('click', () => openItemModal(btn.dataset.edit));
  });

  listEl.querySelectorAll('[data-delete]').forEach((btn) => {
    btn.addEventListener('click', () => deleteItem(btn.dataset.delete));
  });
}

function updateItemCardDom(item) {
  const isLow = isLowStock(item);
  const unitHtml = escapeHtml(item.unit);
  document.querySelectorAll(`.item-card[data-item-id="${CSS.escape(item.id)}"]`).forEach((card) => {
    card.classList.toggle('is-low', isLow);
    const badges = card.querySelector('.item-badges');
    if (badges) {
      const existingLow = badges.querySelector('.badge-low');
      if (isLow && !existingLow) {
        badges.insertAdjacentHTML('beforeend', '<span class="badge badge-low">低库存</span>');
      } else if (!isLow && existingLow) {
        existingLow.remove();
      }
    }
    for (const field of ['qty', 'openedQty']) {
      const readout = card.querySelector(`.qty-readout[data-readout="${field}"]`);
      if (readout) readout.innerHTML = `${escapeHtml(item[field])} <span class="qty-unit">${unitHtml}</span>`;
      const decBtn = card.querySelector(`.step-btn[data-field="${field}"][data-delta="-1"]`);
      if (decBtn) decBtn.disabled = item[field] <= 0;
    }
  });
}

function renderInventory() {
  const listEl = document.getElementById('inventoryList');
  const statsEl = document.getElementById('inventoryStats');
  const lowCount = getLowStockItems().length;
  if (statsEl) {
    statsEl.textContent = `共 ${items.length} 种日用品 · ${categories.length} 个分类 · ${lowCount} 项低库存待补货`;
  }

  const q = searchQuery.trim().toLowerCase();
  const filtered = items.filter((it) => {
    if (selectedCategory && it.category !== selectedCategory) return false;
    return matchesSearch(it, q);
  });

  renderItemGrid(listEl, filtered, '当前筛选条件下暂无物品。点击右上角「+ 新增」添加日用品。');
}

function renderNoRestock() {
  const listEl = document.getElementById('noRestockList');
  const badgeEl = document.getElementById('noRestockBadge');
  const statsEl = document.getElementById('noRestockStats');
  const noRestockItems = getNoRestockItems();

  if (badgeEl) {
    badgeEl.textContent = String(noRestockItems.length);
    badgeEl.classList.toggle('hidden', noRestockItems.length === 0);
  }
  if (statsEl) {
    statsEl.textContent = `共 ${noRestockItems.length} 项低库存阈值为 0（后续不再补货）的物品。`;
  }

  const q = searchQuery.trim().toLowerCase();
  const filtered = noRestockItems.filter((it) => matchesSearch(it, q));
  renderItemGrid(
    listEl,
    filtered,
    noRestockItems.length ? '当前搜索条件下暂无不补货物品。' : '暂无阈值为 0 的不补货物品。',
  );
}

function renderRestock() {
  const listEl = document.getElementById('restockList');
  const badgeEl = document.getElementById('restockBadge');
  const lowItems = getLowStockItems();

  if (badgeEl) {
    badgeEl.textContent = String(lowItems.length);
    badgeEl.classList.toggle('hidden', lowItems.length === 0);
  }
  if (!listEl) return;

  if (!lowItems.length) {
    listEl.innerHTML = '<div class="empty-state">所有日用品库存充足，暂无待补货项目。</div>';
    return;
  }

  listEl.innerHTML = lowItems
    .map((it) => {
      const qtyDetailText = it.qtyDetail ? `（${escapeHtml(it.qtyDetail)}）` : '';
      const openedPart =
        it.openedQty > 0 || it.openedDetail
          ? ` · 拆封 ${escapeHtml(it.openedQty)} ${escapeHtml(it.unit)}${it.openedDetail ? `（${escapeHtml(it.openedDetail)}）` : ''}`
          : '';
      return `
        <button type="button" class="restock-card" data-open-item="${escapeHtml(it.id)}">
          <span class="restock-info">
            <span class="restock-title">${escapeHtml(it.name)}</span>
            <span class="restock-meta">
              ${escapeHtml(it.category)} · 库存 <strong>${escapeHtml(it.qty)} ${escapeHtml(it.unit)}</strong>${qtyDetailText}${openedPart}（总阈值 ${escapeHtml(it.minQty)}）${it.note ? ` · ${escapeHtml(it.note)}` : ''}
            </span>
          </span>
          <span class="restock-arrow" aria-hidden="true">→</span>
        </button>
      `;
    })
    .join('');

  listEl.querySelectorAll('[data-open-item]').forEach((btn) => {
    btn.addEventListener('click', () => openItemModal(btn.dataset.openItem));
  });
}

function renderAll() {
  renderFilters();
  renderInventory();
  renderRestock();
  renderNoRestock();
  renderCategoryManageList();
  updateSyncBadge();
}

function switchTab(tabName) {
  activeTab = tabName;
  document.querySelectorAll('.view-section').forEach((sec) => sec.classList.add('hidden'));
  document.getElementById(`view-${tabName}`)?.classList.remove('hidden');
  document.querySelectorAll('.subnav-tab').forEach((btn) => {
    const active = btn.dataset.tab === tabName;
    btn.classList.toggle('active', active);
    if (active && window.innerWidth <= 820) {
      btn.scrollIntoView({ inline: 'center', block: 'nearest', behavior: 'smooth' });
    }
  });
}

const modal = document.getElementById('itemModal');
const itemForm = document.getElementById('itemForm');
const quickCategoryBox = document.getElementById('quickCategoryBox');
const quickCategoryInput = document.getElementById('quickCategoryInput');
const categoryModal = document.getElementById('categoryModal');
const addCategoryForm = document.getElementById('addCategoryForm');
const newCategoryInput = document.getElementById('newCategoryInput');

function hideQuickCategoryBox() {
  if (quickCategoryBox) quickCategoryBox.classList.add('hidden');
  if (quickCategoryInput) quickCategoryInput.value = '';
}

function openItemModal(editId = '') {
  const existing = editId ? items.find((x) => x.id === editId) : null;
  document.getElementById('modalTitle').textContent = existing ? '编辑物品' : '新增物品';
  document.getElementById('editItemId').value = existing ? existing.id : '';
  document.getElementById('fieldName').value = existing ? existing.name : '';
  renderCategorySelect(existing ? existing.category : selectedCategory);
  hideQuickCategoryBox();
  document.getElementById('fieldQty').value = existing ? existing.qty : 1;
  document.getElementById('fieldQtyDetail').value = existing ? existing.qtyDetail : '';
  document.getElementById('fieldOpenedQty').value = existing ? existing.openedQty : 0;
  document.getElementById('fieldOpenedDetail').value = existing ? existing.openedDetail : '';
  document.getElementById('fieldUnit').value = existing ? existing.unit : '件';
  document.getElementById('fieldMinQty').value = existing ? existing.minQty : 1;
  document.getElementById('fieldNote').value = existing ? existing.note : '';
  modal.classList.remove('hidden');
  document.getElementById('fieldName').focus();
}

function closeItemModal() {
  hideQuickCategoryBox();
  modal.classList.add('hidden');
}

function openCategoryModal() {
  renderCategoryManageList();
  categoryModal.classList.remove('hidden');
  newCategoryInput?.focus();
}

function closeCategoryModal() {
  categoryModal.classList.add('hidden');
  if (newCategoryInput) newCategoryInput.value = '';
}

function handleQuickAddCategory() {
  const added = addCategory(quickCategoryInput?.value);
  if (!added) return;
  renderCategorySelect(added);
  hideQuickCategoryBox();
}

function bindEvents() {
  document.querySelectorAll('.subnav-tab').forEach((btn) => {
    btn.addEventListener('click', () => switchTab(btn.dataset.tab));
  });

  document.getElementById('searchInput')?.addEventListener('input', (e) => {
    searchQuery = e.target.value;
    if (activeTab === 'no-restock') {
      renderNoRestock();
    } else {
      if (activeTab !== 'inventory') switchTab('inventory');
      renderInventory();
    }
  });

  document.getElementById('manageCategoriesBtn')?.addEventListener('click', openCategoryModal);
  document.getElementById('closeCategoryModalBtn')?.addEventListener('click', closeCategoryModal);
  categoryModal?.addEventListener('click', (e) => {
    if (e.target === categoryModal) closeCategoryModal();
  });

  addCategoryForm?.addEventListener('submit', (e) => {
    e.preventDefault();
    const added = addCategory(newCategoryInput?.value);
    if (added && newCategoryInput) {
      newCategoryInput.value = '';
      newCategoryInput.focus();
    }
  });

  document.getElementById('quickAddCategoryBtn')?.addEventListener('click', () => {
    if (!quickCategoryBox) return;
    quickCategoryBox.classList.toggle('hidden');
    if (!quickCategoryBox.classList.contains('hidden')) {
      quickCategoryInput?.focus();
    }
  });
  document.getElementById('confirmQuickCategoryBtn')?.addEventListener('click', handleQuickAddCategory);
  document.getElementById('cancelQuickCategoryBtn')?.addEventListener('click', hideQuickCategoryBox);
  quickCategoryInput?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      handleQuickAddCategory();
    }
  });

  document.getElementById('addItemBtn')?.addEventListener('click', () => openItemModal(''));
  document.getElementById('closeModalBtn')?.addEventListener('click', closeItemModal);
  document.getElementById('cancelModalBtn')?.addEventListener('click', closeItemModal);
  modal?.addEventListener('click', (e) => {
    if (e.target === modal) closeItemModal();
  });

  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    if (categoryModal && !categoryModal.classList.contains('hidden')) closeCategoryModal();
    else if (modal && !modal.classList.contains('hidden')) closeItemModal();
  });

  itemForm?.addEventListener('submit', (e) => {
    e.preventDefault();
    const editId = document.getElementById('editItemId').value.trim();
    const category = normalizeCategoryName(document.getElementById('fieldCategory').value);
    if (!category) {
      showToast('请先选择一个分类，或点击「+ 新分类」创建', 'error');
      return;
    }
    const record = {
      id: editId || `item-${Date.now().toString(36)}`,
      name: document.getElementById('fieldName').value.trim(),
      category,
      qty: parseNonNegInt(document.getElementById('fieldQty').value, 0),
      qtyDetail: document.getElementById('fieldQtyDetail').value.trim().slice(0, 80),
      openedQty: parseNonNegInt(document.getElementById('fieldOpenedQty').value, 0),
      openedDetail: document.getElementById('fieldOpenedDetail').value.trim().slice(0, 80),
      unit: document.getElementById('fieldUnit').value.trim() || '件',
      minQty: parseNonNegInt(document.getElementById('fieldMinQty').value, 0),
      note: document.getElementById('fieldNote').value.trim(),
    };
    if (!record.name) return;

    const newEvents = [];
    if (!categories.includes(record.category)) {
      newEvents.push(categoriesToEvent([...categories, record.category]));
    }
    newEvents.push(itemToEvent(record, 'upsert'));
    closeItemModal();
    enqueueAndSync(newEvents, editId ? `已保存「${record.name}」` : `已新增「${record.name}」`);
  });

  document.getElementById('copyRestockBtn')?.addEventListener('click', async () => {
    const low = getLowStockItems();
    if (!low.length) {
      showToast('当前没有需要补货的物品');
      return;
    }
    const text =
      '【家庭待补货清单】\n' +
      low
        .map((it) => {
          const qtyExtra = it.qtyDetail ? `(${it.qtyDetail})` : '';
          const openedExtra =
            it.openedQty > 0 || it.openedDetail
              ? `，拆封 ${it.openedQty}${it.unit}${it.openedDetail ? `(${it.openedDetail})` : ''}`
              : '';
          return `- [ ] ${it.name}（${it.category}，库存 ${it.qty}${it.unit}${qtyExtra}${openedExtra}${it.note ? `，${it.note}` : ''}）`;
        })
        .join('\n');
    try {
      await navigator.clipboard.writeText(text);
      showToast('已复制待补货清单到剪贴板', 'ok');
    } catch {
      showToast('复制失败，请手动查看清单', 'error');
    }
  });

  document.getElementById('syncNowBtn')?.addEventListener('click', () => {
    if (!familyStore) {
      showToast('请先前往家庭设置配置 meta_family 回写令牌', 'error');
      return;
    }
    if (pendingEvents.length) flushEventsToMetaFamily();
    else syncFromRemote({ silent: false });
  });

  document.getElementById('exportSqliteBtn')?.addEventListener('click', () => {
    if (!sqliteDb) {
      showToast('SQLite 尚未初始化', 'error');
      return;
    }
    const bytes = sqliteDb.export();
    const stamp = new Date().toISOString().slice(0, 10);
    const url = URL.createObjectURL(new Blob([bytes], { type: 'application/x-sqlite3' }));
    const a = Object.assign(document.createElement('a'), { href: url, download: `family-storage-${stamp}.sqlite` });
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    showToast('已导出 SQLite 数据库', 'ok');
  });

  document.getElementById('exportMdBtn')?.addEventListener('click', () => {
    const md = serializeInventoryMarkdown(items, categories);
    const url = URL.createObjectURL(new Blob([md], { type: 'text/markdown;charset=utf-8' }));
    const a = Object.assign(document.createElement('a'), { href: url, download: 'inventory.md' });
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    showToast('已导出 inventory.md', 'ok');
  });

  document.getElementById('lockBtn')?.addEventListener('click', () => standaloneLock?.());
}

async function startStandalone() {
  authGate.classList.remove('hidden');
  const loading = document.getElementById('appLoading');
  const errorPanel = document.getElementById('appError');
  const description = errorPanel.querySelector('.auth-desc');
  const showError = (msg) => {
    loading.classList.add('hidden');
    description.textContent = msg;
    errorPanel.classList.remove('hidden');
  };

  let concealed = false;
  let session;
  let timer;
  const conceal = () => {
    clearTimeout(timer);
    clearTimeout(syncDebounceTimer);
    syncDebounceTimer = null;
    concealed = true;
    items = [];
    categories = [];
    storageEvents = [];
    pendingEvents = [];
    cachedPat = '';
    familyStore = null;
    if (sqliteDb) {
      try { sqliteDb.close(); } catch {}
      sqliteDb = null;
    }
    storageApp.classList.add('hidden');
    authGate.classList.remove('hidden');
    loading.classList.remove('hidden');
    errorPanel.classList.add('hidden');
  };

  window.addEventListener('pagehide', conceal);
  window.addEventListener('pageshow', (e) => {
    if (e.persisted) location.reload();
  });

  try {
    standaloneLock = () => {
      clearSession();
      conceal();
      location.replace(accessPath('family-storage'));
    };

    const sqlPromise = loadSqlJs();
    session = await readSession();
    if (concealed) return;
    if (!session || session.expires <= Date.now()) {
      if (!concealed) standaloneLock();
      return;
    }

    currentMember = session.member;
    if (memberBadge) memberBadge.textContent = session.username || currentMember;

    const familyTokenKey = await deriveFamilyTokenKey(session.rawKey);
    const loadedToken = await loadFamilyWriteToken(familyTokenKey);
    cachedPat = loadedToken.token || '';
    if (!cachedPat) {
      showError('尚未配置 meta_family 专属回写令牌。请先前往家庭空间「账号与同步设置」完成一次性配置。');
      return;
    }

    familyStore = new FamilyGitHubStore(cachedPat, currentMember);
    sqlJs = await sqlPromise;
    if (concealed) return;

    const hasCache = await loadFromCacheFirst();
    authGate.classList.add('hidden');
    storageApp.classList.remove('hidden');
    bindEvents();
    switchTab('inventory');
    if (hasCache) {
      renderAll();
      syncFromRemote({ silent: true });
    } else {
      await syncFromRemote({ silent: true });
    }
    timer = setTimeout(standaloneLock, Math.max(0, session.expires - Date.now()));
  } catch (err) {
    if (!concealed) showError(err?.message || '无法加载家庭库存数据库，请检查家庭登录状态与回写令牌。');
  } finally {
    session?.rawKey.fill(0);
  }
}

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register(new URL('../sw.js', import.meta.url).href, { scope: archiveBase.href }).catch(() => {});
}

startStandalone();
