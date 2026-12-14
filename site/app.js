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

let items = [];
let activeTab = 'inventory';
let selectedLocation = '';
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

function saveLocalItems() {
  try {
    localStorage.setItem(LOCAL_ITEMS_KEY, JSON.stringify({ updatedAt: Date.now(), items }));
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

function serializeInventoryMarkdown(list) {
  const today = new Date().toISOString().slice(0, 10);
  const header = [
    '---',
    'title: 家庭日用品库存清单',
    `updated: ${today}`,
    '---',
    '',
    '# 家庭日用品库存清单',
    '',
    '> 由 **Family Storage**（`app_family_storage`）与 `meta_obsidian` 双向联动维护。可直接在此表格中编辑，提交后自动加密同步至手机端 PWA。',
    '',
    '| ID | 物品名称 | 房间位置 | 分类 | 当前库存 | 单位 | 低库存阈值 | 备注 |',
    '| --- | --- | --- | --- | --- | --- | --- | --- |',
  ];
  const rows = list.map((it) =>
    `| ${sanitizeCell(it.id)} | ${sanitizeCell(it.name)} | ${sanitizeCell(it.location)} | ${sanitizeCell(it.category)} | ${Math.max(0, Number(it.qty) || 0)} | ${sanitizeCell(it.unit)} | ${Math.max(0, Number(it.minQty) || 0)} | ${sanitizeCell(it.note)} |`,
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

    const md = serializeInventoryMarkdown(items);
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

function getLowStockItems() {
  return items.filter((it) => Number(it.qty) <= Number(it.minQty));
}

function renderFilters() {
  const locRoot = document.getElementById('locationFilters');
  const catSelect = document.getElementById('categoryFilter');
  const locations = [...new Set(items.map((it) => it.location).filter(Boolean))];
  const categories = [...new Set(items.map((it) => it.category).filter(Boolean))];

  if (locRoot) {
    const pills = [
      `<button type="button" class="filter-pill${selectedLocation === '' ? ' active' : ''}" data-loc="">全部房间</button>`,
      ...locations.map(
        (loc) =>
          `<button type="button" class="filter-pill${selectedLocation === loc ? ' active' : ''}" data-loc="${escapeHtml(loc)}">${escapeHtml(loc)}</button>`,
      ),
    ];
    locRoot.innerHTML = pills.join('');
    locRoot.querySelectorAll('[data-loc]').forEach((btn) => {
      btn.addEventListener('click', () => {
        selectedLocation = btn.dataset.loc;
        renderAll();
      });
    });
  }

  if (catSelect) {
    const prev = selectedCategory;
    catSelect.innerHTML =
      '<option value="">全部分类</option>' +
      categories.map((c) => `<option value="${escapeHtml(c)}">${escapeHtml(c)}</option>`).join('');
    catSelect.value = categories.includes(prev) ? prev : '';
    selectedCategory = catSelect.value;
  }
}

function renderInventory() {
  const listEl = document.getElementById('inventoryList');
  const statsEl = document.getElementById('inventoryStats');
  const lowCount = getLowStockItems().length;
  if (statsEl) {
    statsEl.textContent = `共 ${items.length} 种日用品 · ${lowCount} 项低库存待补货`;
  }

  const q = searchQuery.trim().toLowerCase();
  const filtered = items.filter((it) => {
    if (selectedLocation && it.location !== selectedLocation) return false;
    if (selectedCategory && it.category !== selectedCategory) return false;
    if (q) {
      const hay = `${it.name} ${it.location} ${it.category} ${it.note}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  if (!listEl) return;
  if (!filtered.length) {
    listEl.innerHTML = '<div class="empty-state">当前筛选条件下暂无物品。点击右上角「+ 新增」添加日用品。</div>';
    return;
  }

  listEl.innerHTML = filtered
    .map((it) => {
      const isLow = Number(it.qty) <= Number(it.minQty);
      return `
        <article class="item-card${isLow ? ' is-low' : ''}">
          <div class="item-top">
            <div>
              <h2 class="item-name">${escapeHtml(it.name)}</h2>
              <div class="item-badges">
                <span class="badge badge-loc">${escapeHtml(it.location)}</span>
                <span class="badge">${escapeHtml(it.category)}</span>
                ${isLow ? '<span class="badge badge-low">低库存</span>' : ''}
              </div>
            </div>
            <button type="button" class="edit-link-btn" data-edit="${escapeHtml(it.id)}">编辑</button>
          </div>
          ${it.note ? `<p class="item-note">${escapeHtml(it.note)}</p>` : ''}
          <div class="item-controls">
            <div class="qty-stepper">
              <button type="button" class="step-btn" data-delta="-1" data-id="${escapeHtml(it.id)}" aria-label="减少库存"${it.qty <= 0 ? ' disabled' : ''}>−</button>
              <div class="qty-readout">
                ${escapeHtml(it.qty)} ${escapeHtml(it.unit)}
                <small>阈值 ${escapeHtml(it.minQty)}</small>
              </div>
              <button type="button" class="step-btn" data-delta="1" data-id="${escapeHtml(it.id)}" aria-label="增加库存">+</button>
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
      const next = Math.max(0, Number(item.qty) + Number(btn.dataset.delta));
      if (next === item.qty) return;
      item.qty = next;
      persistAndSync(`已更新「${item.name}」库存为 ${item.qty} ${item.unit}`);
    });
  });

  listEl.querySelectorAll('[data-edit]').forEach((btn) => {
    btn.addEventListener('click', () => openItemModal(btn.dataset.edit));
  });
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
      const suggestedAdd = Math.max(1, Number(it.minQty) * 2 - Number(it.qty));
      return `
        <article class="restock-card">
          <div class="restock-info">
            <h3>${escapeHtml(it.name)}</h3>
            <div class="restock-meta">
              ${escapeHtml(it.location)} · ${escapeHtml(it.category)} · 当前 <strong>${escapeHtml(it.qty)} ${escapeHtml(it.unit)}</strong>（阈值 ${escapeHtml(it.minQty)}）${it.note ? ` · ${escapeHtml(it.note)}` : ''}
            </div>
          </div>
          <button type="button" class="btn-primary" data-restock="${escapeHtml(it.id)}" data-add="${suggestedAdd}">
            已买 (+${suggestedAdd}${escapeHtml(it.unit)})
          </button>
        </article>
      `;
    })
    .join('');

  listEl.querySelectorAll('[data-restock]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const item = items.find((x) => x.id === btn.dataset.restock);
      if (!item) return;
      const add = Number(btn.dataset.add) || 1;
      item.qty = Number(item.qty) + add;
      persistAndSync(`已补货「${item.name}」+${add}${item.unit}，当前库存 ${item.qty}${item.unit}`);
    });
  });
}

function renderAll() {
  renderFilters();
  renderInventory();
  renderRestock();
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
const deleteItemBtn = document.getElementById('deleteItemBtn');

function openItemModal(editId = '') {
  const existing = editId ? items.find((x) => x.id === editId) : null;
  document.getElementById('modalTitle').textContent = existing ? '编辑物品' : '新增物品';
  document.getElementById('editItemId').value = existing ? existing.id : '';
  document.getElementById('fieldName').value = existing ? existing.name : '';
  document.getElementById('fieldLocation').value = existing ? existing.location : selectedLocation || '储藏室';
  document.getElementById('fieldCategory').value = existing ? existing.category : selectedCategory || '日用';
  document.getElementById('fieldQty').value = existing ? existing.qty : 1;
  document.getElementById('fieldUnit').value = existing ? existing.unit : '件';
  document.getElementById('fieldMinQty').value = existing ? existing.minQty : 1;
  document.getElementById('fieldNote').value = existing ? existing.note : '';
  deleteItemBtn.classList.toggle('hidden', !existing);
  modal.classList.remove('hidden');
  document.getElementById('fieldName').focus();
}

function closeItemModal() {
  modal.classList.add('hidden');
}

function bindEvents() {
  document.querySelectorAll('.subnav-tab').forEach((btn) => {
    btn.addEventListener('click', () => switchTab(btn.dataset.tab));
  });

  document.getElementById('searchInput')?.addEventListener('input', (e) => {
    searchQuery = e.target.value;
    if (activeTab !== 'inventory') switchTab('inventory');
    renderInventory();
  });

  document.getElementById('categoryFilter')?.addEventListener('change', (e) => {
    selectedCategory = e.target.value;
    renderInventory();
  });

  document.getElementById('addItemBtn')?.addEventListener('click', () => openItemModal(''));
  document.getElementById('closeModalBtn')?.addEventListener('click', closeItemModal);
  document.getElementById('cancelModalBtn')?.addEventListener('click', closeItemModal);
  modal?.addEventListener('click', (e) => {
    if (e.target === modal) closeItemModal();
  });

  itemForm?.addEventListener('submit', (e) => {
    e.preventDefault();
    const editId = document.getElementById('editItemId').value.trim();
    const record = {
      id: editId || `item-${Date.now().toString(36)}`,
      name: document.getElementById('fieldName').value.trim(),
      location: document.getElementById('fieldLocation').value.trim() || '储藏室',
      category: document.getElementById('fieldCategory').value.trim() || '日用',
      qty: Math.max(0, Number(document.getElementById('fieldQty').value) || 0),
      unit: document.getElementById('fieldUnit').value.trim() || '件',
      minQty: Math.max(0, Number(document.getElementById('fieldMinQty').value) || 0),
      note: document.getElementById('fieldNote').value.trim(),
    };
    if (!record.name) return;

    if (editId) {
      const idx = items.findIndex((x) => x.id === editId);
      if (idx >= 0) items[idx] = record;
    } else {
      items.push(record);
    }
    closeItemModal();
    persistAndSync(editId ? `已保存「${record.name}」` : `已新增「${record.name}」`);
  });

  deleteItemBtn?.addEventListener('click', () => {
    const editId = document.getElementById('editItemId').value.trim();
    if (!editId) return;
    const target = items.find((x) => x.id === editId);
    if (!target || !window.confirm(`确认删除「${target.name}」？`)) return;
    items = items.filter((x) => x.id !== editId);
    closeItemModal();
    persistAndSync(`已删除「${target.name}」`);
  });

  document.getElementById('copyRestockBtn')?.addEventListener('click', async () => {
    const low = getLowStockItems();
    if (!low.length) {
      showToast('当前没有需要补货的物品');
      return;
    }
    const text =
      '【家庭待补货清单】\n' +
      low.map((it) => `- [ ] ${it.name}（${it.location}，剩 ${it.qty}${it.unit}${it.note ? `，${it.note}` : ''}）`).join('\n');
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
    const md = serializeInventoryMarkdown(items);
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
      items = localCache && localTs > remoteTs ? localCache.items : Array.isArray(remoteData.items) ? remoteData.items : [];
    } else if (localCache) {
      items = localCache.items;
      showToast('正在使用本机缓存（完成 storage-key.json 上传与同步后即可跨设备读取）');
    } else if (opened.status === 'missing-key') {
      showError('尚未配置加密密钥。请在私人领域「Profile」中生成并上传 storage-key.json 到 app_family_storage 仓库。');
      return;
    } else {
      items = [];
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
