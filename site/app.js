import { deriveAppKey, loadArchive } from '/private/envelope.js?v=5';
import { clearSession, readSession } from '/private/session.js?v=1';
import { accessPath } from '/private/routes.js?v=13';
import { decode, encode, verifyContentKey } from '/private/vault.js?v=4';
import { readLocalVault, readPublishedVault } from '/private/vault-store.js?v=1';

const archiveBase = new URL('../', import.meta.url);
const LOCAL_ITEMS_KEY = 'family-storage:items-v1';
const LOCAL_PAT_KEY = 'family-storage:pat-box-v1';
const META_OWNER = 'jonathanzhuxh';
const META_REPO = 'meta_obsidian';
const META_PATH = 'app/family_storage/inventory.md';
const PAT_AAD = new TextEncoder().encode('family-storage/github-pat-v1');

const authGate = document.getElementById('authGate');
const storageApp = document.getElementById('storageApp');
const statusToast = document.getElementById('statusToast');
const syncPill = document.getElementById('syncPill');
const tokenStatus = document.getElementById('tokenStatus');

const DEFAULT_CATEGORIES = ['纸品', '清洁', '洗护', '母婴', '宠物', '饮品'];

let items = [];
let categories = [];
let activeTab = 'inventory';
let selectedCategory = '';
let searchQuery = '';
let patCryptoKey = null;
let cachedPat = '';
let standaloneLock = null;
let toastTimer = null;
let syncInFlight = false;
let syncQueued = false;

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
    qty: parseNonNegInt(it?.qty, 0),
    qtyDetail: String(it?.qtyDetail || '').trim().slice(0, 80),
    openedQty: parseNonNegInt(it?.openedQty, 0),
    openedDetail: String(it?.openedDetail || '').trim().slice(0, 80),
    unit: String(it?.unit || '件').trim(),
    minQty: parseNonNegInt(it?.minQty, 1),
    note: String(it?.note || '').trim(),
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

function saveLocalItems() {
  try {
    localStorage.setItem(LOCAL_ITEMS_KEY, JSON.stringify({ updatedAt: Date.now(), categories, items }));
  } catch {}
}

function readLocalItems() {
  try {
    const raw = localStorage.getItem(LOCAL_ITEMS_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed?.items) ? parsed : null;
  } catch {
    return null;
  }
}

async function encryptPat(pat) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const buf = new TextEncoder().encode(pat);
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: PAT_AAD }, patCryptoKey, buf);
  return { iv: encode(iv), ct: encode(new Uint8Array(ct)) };
}

async function decryptPat(box) {
  if (!box?.iv || !box?.ct || !patCryptoKey) return '';
  const pt = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: decode(box.iv), additionalData: PAT_AAD },
    patCryptoKey,
    decode(box.ct),
  );
  return new TextDecoder().decode(pt);
}

function maskPat(pat) {
  if (!pat || pat.length < 10) return '已配置';
  return `${pat.slice(0, 8)}••••${pat.slice(-4)}`;
}

async function loadSavedPat() {
  try {
    const raw = localStorage.getItem(LOCAL_PAT_KEY);
    if (raw) {
      const localPat = await decryptPat(JSON.parse(raw));
      if (localPat) return localPat;
    }
  } catch {}
  try {
    const res = await fetch(new URL('write-token.enc.json', archiveBase), { cache: 'no-cache', credentials: 'omit' });
    if (res.ok) {
      const sharedPat = await decryptPat(await res.json());
      if (sharedPat) {
        try {
          const box = await encryptPat(sharedPat);
          localStorage.setItem(LOCAL_PAT_KEY, JSON.stringify(box));
        } catch {}
        return sharedPat;
      }
    }
  } catch {}
  return '';
}

function updateSyncBadge() {
  const hasPat = Boolean(cachedPat);
  if (syncPill) {
    syncPill.textContent = hasPat ? '已连 meta_obsidian' : '仅本地缓存';
    syncPill.classList.toggle('connected', hasPat);
  }
  if (tokenStatus) {
    tokenStatus.textContent = hasPat
      ? `✓ 已加密保存回写令牌（${maskPat(cachedPat)}），库存变动将自动同步到 meta_obsidian`
      : '未配置回写令牌（当前改动仅保存在本设备浏览器）';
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
    '> 由 **Family Storage**（`app_family_storage`）与 `meta_obsidian` 双向联动维护。可直接在此表格中编辑，提交后自动加密同步至手机端 PWA。',
    '',
    '| ID | 物品名称 | 分类 | 库存 | 库存补充 | 拆封 | 拆封补充 | 单位 | 低库存阈值 | 备注 |',
    '| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |',
  ];
  const rows = list.map((it) =>
    `| ${sanitizeCell(it.id)} | ${sanitizeCell(it.name)} | ${sanitizeCell(it.category)} | ${parseNonNegInt(it.qty, 0)} | ${sanitizeCell(it.qtyDetail)} | ${parseNonNegInt(it.openedQty, 0)} | ${sanitizeCell(it.openedDetail)} | ${sanitizeCell(it.unit)} | ${parseNonNegInt(it.minQty, 0)} | ${sanitizeCell(it.note)} |`,
  );
  return [...header, ...rows, ''].join('\n');
}

function toBase64Utf8(str) {
  const bytes = new TextEncoder().encode(str);
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

async function writeBackToMetaObsidian({ silent = false } = {}) {
  if (!cachedPat) return;
  if (syncInFlight) {
    syncQueued = true;
    return;
  }
  syncInFlight = true;
  if (!silent) showToast('正在写回 meta_obsidian…');
  try {
    const apiUrl = `https://api.github.com/repos/${META_OWNER}/${META_REPO}/contents/${META_PATH}`;
    const headers = {
      Authorization: `Bearer ${cachedPat}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
    };
    let sha;
    const getRes = await fetch(apiUrl, { headers, cache: 'no-store', credentials: 'omit' });
    if (getRes.ok) {
      const meta = await getRes.json();
      sha = meta.sha;
    } else if (getRes.status !== 404) {
      throw new Error(`读取远端状态失败（HTTP ${getRes.status}）`);
    }

    const md = serializeInventoryMarkdown(items, categories);
    const putRes = await fetch(apiUrl, {
      method: 'PUT',
      headers: { ...headers, 'Content-Type': 'application/json' },
      credentials: 'omit',
      body: JSON.stringify({
        message: `chore(family-storage): update inventory (${new Date().toISOString().slice(0, 16)}Z)`,
        content: toBase64Utf8(md),
        branch: 'main',
        ...(sha ? { sha } : {}),
      }),
    });
    if (!putRes.ok) {
      const errText = putRes.status === 403 ? '令牌缺少 meta_obsidian Contents 写权限（403）' : `写回失败（HTTP ${putRes.status}）`;
      throw new Error(errText);
    }
    showToast('已同步写回 meta_obsidian（将自动触发加密重建）', 'ok');
  } catch (err) {
    showToast(err?.message || '写回 meta_obsidian 失败，已保留本地修改', 'error');
  } finally {
    syncInFlight = false;
    if (syncQueued) {
      syncQueued = false;
      writeBackToMetaObsidian({ silent: true });
    }
  }
}

function persistAndSync(toastMsg) {
  saveLocalItems();
  renderAll();
  if (cachedPat) {
    writeBackToMetaObsidian();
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
  categories.push(name);
  persistAndSync(`已新增分类「${name}」`);
  return name;
}

function deleteCategory(cat) {
  const count = countItemsInCategory(cat);
  if (count > 0) {
    showToast(`「${cat}」下仍有 ${count} 件物品，请先移走或删除物品后再删除该分类`, 'error');
    return false;
  }
  if (!window.confirm(`确认删除分类「${cat}」？`)) return false;
  categories = categories.filter((c) => c !== cat);
  if (selectedCategory === cat) selectedCategory = '';
  persistAndSync(`已删除分类「${cat}」`);
  return true;
}

function deleteItem(id) {
  const target = items.find((x) => x.id === id);
  if (!target || !window.confirm(`确认删除「${target.name}」？`)) return;
  items = items.filter((x) => x.id !== id);
  persistAndSync(`已删除「${target.name}」`);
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
        <article class="item-card${isLow ? ' is-low' : ''}">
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
                  <div class="qty-readout">${escapeHtml(it.qty)} <span class="qty-unit">${escapeHtml(it.unit)}</span></div>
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
                  <div class="qty-readout">${escapeHtml(it.openedQty)} <span class="qty-unit">${escapeHtml(it.unit)}</span></div>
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
      const label = field === 'openedQty' ? '拆封' : '库存';
      persistAndSync(`已更新「${item.name}」${label}为 ${next} ${item.unit}`);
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
      saveLocalItems();
      renderRestock();
      if (listEl.id === 'inventoryList') renderNoRestock();
      else renderInventory();
      const label = field === 'openedDetail' ? '拆封补充' : '库存补充';
      if (cachedPat) {
        writeBackToMetaObsidian();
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

    if (!categories.includes(record.category)) {
      categories.push(record.category);
    }

    if (editId) {
      const idx = items.findIndex((x) => x.id === editId);
      if (idx >= 0) items[idx] = record;
    } else {
      items.push(record);
    }
    closeItemModal();
    persistAndSync(editId ? `已保存「${record.name}」` : `已新增「${record.name}」`);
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

  document.getElementById('tokenForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const input = document.getElementById('patInput');
    const saveBtn = document.getElementById('saveTokenBtn');
    const pat = input.value.trim();
    if (!pat) {
      showToast('请先粘贴 GitHub Personal Access Token', 'error');
      return;
    }
    if (!patCryptoKey) {
      showToast('加密会话尚未就绪，请刷新页面后重试', 'error');
      return;
    }
    if (saveBtn) {
      saveBtn.disabled = true;
      saveBtn.textContent = '验证并保存中…';
    }
    try {
      const headers = {
        Authorization: `Bearer ${pat}`,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
      };
      const checkRes = await fetch(`https://api.github.com/repos/${META_OWNER}/${META_REPO}`, {
        headers,
        cache: 'no-store',
        credentials: 'omit',
      });
      if (checkRes.status === 401) throw new Error('令牌无效或已过期（HTTP 401）');
      if (checkRes.status === 404 || checkRes.status === 403) {
        throw new Error(`令牌无权访问 ${META_OWNER}/${META_REPO}（HTTP ${checkRes.status}）`);
      }
      if (!checkRes.ok) throw new Error(`GitHub 验证失败（HTTP ${checkRes.status}）`);

      const box = await encryptPat(pat);
      localStorage.setItem(LOCAL_PAT_KEY, JSON.stringify(box));
      cachedPat = pat;
      input.value = '';
      updateSyncBadge();

      // 如该 PAT 同时具备 app_family_storage 写权限，顺带加密上传 write-token.enc.json 实现跨设备/PWA 共享
      let shared = false;
      try {
        const sharedUrl = `https://api.github.com/repos/${META_OWNER}/app_family_storage/contents/write-token.enc.json`;
        let sha;
        const g = await fetch(sharedUrl, { headers, cache: 'no-store', credentials: 'omit' });
        if (g.ok) sha = (await g.json()).sha;
        const p = await fetch(sharedUrl, {
          method: 'PUT',
          headers: { ...headers, 'Content-Type': 'application/json' },
          credentials: 'omit',
          body: JSON.stringify({
            message: 'chore: update encrypted Family Storage write token',
            content: toBase64Utf8(JSON.stringify(box, null, 2) + '\n'),
            branch: 'main',
            ...(sha ? { sha } : {}),
          }),
        });
        shared = p.ok;
      } catch {}

      showToast(
        shared
          ? '✓ 令牌验证通过并已跨设备加密同步，后续修改将自动写回 meta_obsidian'
          : '✓ 令牌验证通过并已加密保存在本设备，后续修改将自动写回 meta_obsidian',
        'ok',
      );
    } catch (err) {
      showToast(err?.message || '保存令牌失败', 'error');
    } finally {
      if (saveBtn) {
        saveBtn.disabled = false;
        saveBtn.textContent = '验证并加密保存';
      }
    }
  });

  document.getElementById('clearTokenBtn')?.addEventListener('click', () => {
    localStorage.removeItem(LOCAL_PAT_KEY);
    cachedPat = '';
    updateSyncBadge();
    showToast('已清除本设备的回写令牌');
  });

  document.getElementById('syncNowBtn')?.addEventListener('click', () => {
    if (!cachedPat) {
      showToast('请先在左侧保存 GitHub 回写令牌', 'error');
      return;
    }
    writeBackToMetaObsidian();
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
    concealed = true;
    items = [];
    categories = [];
    cachedPat = '';
    patCryptoKey = null;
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
    const verify = async (key) => {
      const local = readLocalVault();
      if (local && (await verifyContentKey(local.vault, key))) return true;
      const published = await readPublishedVault();
      return Boolean(published && (await verifyContentKey(published, key)));
    };

    standaloneLock = () => {
      clearSession();
      conceal();
      location.replace(accessPath('family-storage'));
    };

    session = await readSession();
    if (concealed) return;
    if (!session || !(await verify(session.rawKey)) || session.expires <= Date.now()) {
      if (!concealed) standaloneLock();
      return;
    }

    patCryptoKey = await deriveAppKey(session.rawKey, 'family-storage');
    cachedPat = await loadSavedPat();

    const opened = await loadArchive(session.rawKey, 'family-storage', archiveBase);
    if (concealed) return;

    const localCache = readLocalItems();
    if (opened.status === 'ready') {
      const remoteData = JSON.parse(opened.text);
      const remoteTs = Date.parse(remoteData.updatedAt || '') || 0;
      const localTs = Number(localCache?.updatedAt || 0);
      const useLocal = Boolean(localCache && localTs > remoteTs);
      const sourceItems = useLocal ? localCache.items : Array.isArray(remoteData.items) ? remoteData.items : [];
      const sourceCats = useLocal ? localCache.categories : remoteData.categories;
      items = sourceItems.map(normalizeItem);
      categories = buildCategoryList(sourceCats, items);
    } else if (localCache) {
      items = localCache.items.map(normalizeItem);
      categories = buildCategoryList(localCache.categories, items);
      showToast('正在使用本机缓存（完成 storage-key.json 上传与同步后即可跨设备读取）');
    } else if (opened.status === 'missing-key') {
      showError('尚未配置加密密钥。请在私人领域「Profile」中生成并上传 storage-key.json 到 app_family_storage 仓库。');
      return;
    } else {
      items = [];
      categories = [...DEFAULT_CATEGORIES];
      showToast('加密库存尚未发布，可先在此添加物品或前往 meta_obsidian 运行同步工作流。');
    }

    authGate.classList.add('hidden');
    storageApp.classList.remove('hidden');
    bindEvents();
    renderAll();
    switchTab('inventory');
    timer = setTimeout(standaloneLock, Math.max(0, session.expires - Date.now()));
  } catch {
    if (!concealed) showError('无法解密库存档案。请确认当前私人领域账号与 storage-key.json 匹配。');
  } finally {
    session?.rawKey.fill(0);
  }
}

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register(new URL('../sw.js', import.meta.url).href, { scope: archiveBase.href }).catch(() => {});
}

startStandalone();
