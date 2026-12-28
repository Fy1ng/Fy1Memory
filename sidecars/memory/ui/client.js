(() => {
  const IS_FULL = Boolean(window.__FY1_MEMORY_FULL__);

  // Sync light/dark polarity from host --background luminance (pushed onto :root by /preload.js)
  function syncThemeScheme() {
    try {
      const hasHostBg = Boolean(
        document.documentElement.style.getPropertyValue('--background').trim() ||
        getComputedStyle(document.documentElement).getPropertyValue('--background').trim(),
      );
      let theme = 'light';
      if (hasHostBg) {
        const probe = document.createElement('span');
        probe.style.cssText = 'position:absolute;visibility:hidden;color:var(--background, #f7f7f8)';
        document.documentElement.appendChild(probe);
        const c = getComputedStyle(probe).color;
        probe.remove();
        const nums = (c.match(/[\d.]+/g) || []).map(Number);
        if (nums.length >= 3) {
          const scale = c.startsWith('color(') ? 1 : 255;
          const [r, g, b] = nums.slice(0, 3).map(v => v / scale);
          const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
          theme = lum < 0.5 ? 'dark' : 'light';
        }
      } else if (typeof window.matchMedia === 'function' && window.matchMedia('(prefers-color-scheme: dark)').matches) {
        theme = 'dark';
      }
      if (document.documentElement.dataset.theme !== theme) {
        document.documentElement.dataset.theme = theme;
      }
    } catch {}
  }

  syncThemeScheme();
  if (typeof MutationObserver === 'function') {
    new MutationObserver(syncThemeScheme).observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['style'],
    });
  }
  if (typeof window.matchMedia === 'function') {
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    if (mq && typeof mq.addEventListener === 'function') {
      mq.addEventListener('change', syncThemeScheme);
    }
  }

  const TYPE_LABELS = {
    user: '个人偏好',
    feedback: '协作纠偏',
    project: '项目决策',
    dead_end: '排错踩坑',
    reference: '外部参考',
  };

  const STATUS_LABELS = {
    active: '生效中',
    pending_review: '待确认',
    superseded: '已取代',
    archived: '已归档',
  };

  const SOURCE_LABELS = {
    explicit: '显式写入',
    manual_ui: '手动编辑',
    auto: '自动提炼',
  };

  const state = {
    tab: IS_FULL ? 'library' : 'session',
    snapshot: null,
    workspaceUris: [],
    conversationId: (window.sidecar && window.sidecar.conversationId) || '',
    filters: { scope: 'all', status: 'active', type: 'all', source: 'all', importance: 'all' },
    sort: { by: 'updated_at', dir: 'desc' },
    searchQuery: '',
    searchResults: null,
    selectedIds: new Set(),
    lastSelectedId: '',
    editingCard: null,
    busy: false,
  };

  function esc(s) {
    return String(s ?? '').replace(/[&<>"']/g, ch => ({
      '&': '&amp;',
      '<': '&lt;',
      '>': '&gt;',
      '"': '&quot;',
      "'": '&#39;',
    }[ch]));
  }

  function formatDateTime(isoStr) {
    const raw = String(isoStr || '').trim();
    if (!raw) return '';
    const d = new Date(raw);
    if (Number.isNaN(d.getTime())) return raw;
    const pad = n => String(n).padStart(2, '0');
    return (
      d.getFullYear() + '-' +
      pad(d.getMonth() + 1) + '-' +
      pad(d.getDate()) + ' ' +
      pad(d.getHours()) + ':' +
      pad(d.getMinutes()) + ':' +
      pad(d.getSeconds())
    );
  }

  function parseIsoMs(isoStr) {
    const ms = Date.parse(String(isoStr || '').trim());
    return Number.isFinite(ms) ? ms : 0;
  }

  function sortCards(list) {
    const by = state.sort.by || 'updated_at';
    const mul = state.sort.dir === 'asc' ? 1 : -1;
    return [...list].sort((a, b) => {
      let diff = 0;
      if (by === 'updated_at') {
        diff = (parseIsoMs(a.updated_at) - parseIsoMs(b.updated_at)) * mul;
      } else if (by === 'created_at') {
        diff = (parseIsoMs(a.created_at) - parseIsoMs(b.created_at)) * mul;
      } else if (by === 'last_recalled_at') {
        const ta = parseIsoMs(a.last_recalled_at);
        const tb = parseIsoMs(b.last_recalled_at);
        if (ta === 0 && tb !== 0) return 1;
        if (tb === 0 && ta !== 0) return -1;
        diff = (ta - tb) * mul;
      } else if (by === 'importance') {
        diff = (Number(a.importance || 0) - Number(b.importance || 0)) * mul;
      } else if (by === 'recall_count') {
        diff = (Number(a.recall_count || 0) - Number(b.recall_count || 0)) * mul;
      } else if (by === 'title') {
        diff = String(a.title || '').localeCompare(String(b.title || ''), 'zh-CN', { numeric: true }) * mul;
      } else if (by === 'type') {
        const la = TYPE_LABELS[a.type] || String(a.type || '');
        const lb = TYPE_LABELS[b.type] || String(b.type || '');
        diff = la.localeCompare(lb, 'zh-CN') * mul;
      } else if (by === 'source') {
        const la = SOURCE_LABELS[a.source] || String(a.source || '');
        const lb = SOURCE_LABELS[b.source] || String(b.source || '');
        diff = la.localeCompare(lb, 'zh-CN') * mul;
      }
      if (diff !== 0) return diff;
      const updDiff = parseIsoMs(b.updated_at) - parseIsoMs(a.updated_at);
      if (updDiff !== 0) return updDiff;
      const crtDiff = parseIsoMs(b.created_at) - parseIsoMs(a.created_at);
      if (crtDiff !== 0) return crtDiff;
      return String(a.id || '').localeCompare(String(b.id || ''));
    });
  }

  let toastTimer = null;
  function showToast(msg) {
    const el = document.getElementById('toast');
    if (!el) return;
    el.textContent = msg;
    el.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove('show'), 2800);
  }

  function isUserEditing() {
    const modal = document.getElementById('editModal');
    if (modal && modal.classList.contains('open')) return true;
    const confirmModal = document.getElementById('confirmModal');
    if (confirmModal && confirmModal.classList.contains('open')) return true;
    if (state.tab === 'profile' || state.tab === 'settings') return true;
    if (state.selectedIds.size > 0) return true;
    const ae = document.activeElement;
    if (ae && ['INPUT', 'TEXTAREA', 'SELECT'].includes(ae.tagName)) return true;
    return false;
  }

  let confirmResolver = null;
  function closeConfirmDialog(accepted) {
    const modal = document.getElementById('confirmModal');
    if (modal) modal.classList.remove('open');
    if (confirmResolver) {
      const resolve = confirmResolver;
      confirmResolver = null;
      resolve(Boolean(accepted));
    }
  }

  // Custom in-page confirmation modal (never uses window.confirm, which sandboxed Sidecar iframes silently block)
  function askConfirmDialog({
    title = '确认彻底删除',
    message = '确认执行此操作?',
    subtext = '此操作将永久移除对应文件且不可撤销.',
    confirmLabel = '确认彻底删除',
  } = {}) {
    if (confirmResolver) closeConfirmDialog(false);
    const modal = document.getElementById('confirmModal');
    if (!modal) return Promise.resolve(false);
    document.getElementById('confirmTitle').textContent = title;
    document.getElementById('confirmMessage').textContent = message;
    const subEl = document.getElementById('confirmSubtext');
    if (subEl) {
      subEl.textContent = subtext || '';
      subEl.style.display = subtext ? '' : 'none';
    }
    document.getElementById('acceptConfirmBtn').textContent = confirmLabel;
    modal.classList.add('open');
    return new Promise(resolve => {
      confirmResolver = resolve;
    });
  }

  function clearSelection() {
    state.selectedIds.clear();
    state.lastSelectedId = '';
  }

  function pruneSelectionToSnapshot() {
    const existingIds = new Set((state.snapshot?.cards || []).map(c => c.id));
    for (const id of [...state.selectedIds]) {
      if (!existingIds.has(id)) state.selectedIds.delete(id);
    }
    if (state.lastSelectedId && !existingIds.has(state.lastSelectedId)) {
      state.lastSelectedId = '';
    }
  }

  async function apiPost(endpoint, payload = {}) {
    const fetcher = (window.sidecar && typeof window.sidecar.fetch === 'function')
      ? window.sidecar.fetch
      : (u, opts) => fetch(u, {
          ...opts,
          headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
        });
    const res = await fetcher(endpoint, {
      method: 'POST',
      body: JSON.stringify(payload),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || ('HTTP ' + res.status));
    return data;
  }

  async function loadSnapshot({ isAutoRefresh = false } = {}) {
    try {
      const data = await apiPost('/api/snapshot', {
        conversationId: state.conversationId,
        workspaceUris: state.workspaceUris,
      });
      if (isAutoRefresh && isUserEditing()) return;
      state.snapshot = data;
      pruneSelectionToSnapshot();
      renderTopbar();
      renderTabs();
      renderMain();
    } catch (err) {
      if (isAutoRefresh && isUserEditing()) return;
      const view = document.getElementById('mainView');
      if (view) {
        view.innerHTML = '<div class="empty">连接 Sidecar 失败: ' + esc(err.message) + '</div>';
      }
    }
  }

  function renderTopbar() {
    const snap = state.snapshot;
    if (!snap) return;
    const emb = snap.embedder || {};
    const cfgErr = snap.config?._configError || '';
    const dot = document.getElementById('healthDot');
    const embPill = document.getElementById('embedPill');

    if (cfgErr) {
      dot.className = 'brand-dot err';
    } else if (emb.state === 'ready') {
      dot.className = 'brand-dot';
    } else if (emb.state === 'downloading' || emb.state === 'loading') {
      dot.className = 'brand-dot warn';
    } else if (emb.state === 'disabled') {
      dot.className = 'brand-dot';
    } else {
      dot.className = 'brand-dot err';
    }

    if (emb.state === 'ready') {
      embPill.className = 'pill ok clickable';
      embPill.textContent = 'Qwen3 ONNX 就绪';
    } else if (emb.state === 'downloading' || emb.state === 'loading') {
      embPill.className = 'pill warn clickable';
      const pct = emb.progress && emb.progress.percent ? (' ' + emb.progress.percent + '%') : '';
      embPill.textContent = (emb.state === 'downloading' ? '模型下载中' : '模型加载中') + pct;
    } else if (emb.state === 'disabled') {
      embPill.className = 'pill clickable';
      embPill.textContent = '纯 BM25 模式';
    } else {
      embPill.className = 'pill warn clickable';
      embPill.textContent = 'BM25 降级 (点击加载向量)';
    }
  }

  function renderConfigErrorBanner() {
    const cfgErr = state.snapshot?.config?._configError;
    if (!cfgErr) return '';
    return (
      '<div class="error-banner">' +
        '<div><strong>配置文件校验异常, 后台自动提炼与 Dreaming 已自动停用保护:</strong> ' + esc(cfgErr) + '</div>' +
        '<div style="margin-top:6px;"><button class="btn sm" id="goSettingsFixBtn">前往设置修复并保存</button></div>' +
      '</div>'
    );
  }

  function bindBannerActions(root) {
    const btn = root.querySelector('#goSettingsFixBtn');
    if (btn) {
      btn.onclick = () => {
        state.tab = 'settings';
        renderTabs();
        renderMain();
      };
    }
  }

  function renderTabs() {
    const snap = state.snapshot || {};
    const pendingCount = snap.stats?.byStatus?.pending_review || 0;
    const sessionCount = (snap.sessionInjections || []).length;
    const defs = IS_FULL
      ? [
          { id: 'library', label: '记忆库', count: snap.stats?.byStatus?.active || 0 },
          { id: 'pending', label: '待确认', count: pendingCount, warn: pendingCount > 0 },
          { id: 'session', label: '当前会话', count: sessionCount },
          { id: 'profile', label: '常驻画像' },
          { id: 'dream', label: 'Dreaming & 索引' },
          { id: 'settings', label: '设置' },
        ]
      : [
          { id: 'session', label: '本会话注入', count: sessionCount },
          { id: 'pending', label: '待确认', count: pendingCount, warn: pendingCount > 0 },
          { id: 'search', label: '搜索 / 新建' },
          { id: 'settings', label: '状态与设置' },
        ];

    const bar = document.getElementById('tabBar');
    bar.innerHTML = defs.map(d => {
      const badge = d.count > 0 ? '<span class="badge' + (d.warn ? ' warn' : '') + '">' + d.count + '</span>' : '';
      return '<button class="tab' + (state.tab === d.id ? ' active' : '') + '" data-tab="' + d.id + '">' + esc(d.label) + badge + '</button>';
    }).join('');
    bar.querySelectorAll('.tab').forEach(btn => {
      btn.onclick = () => {
        if (state.tab !== btn.dataset.tab) clearSelection();
        state.tab = btn.dataset.tab;
        renderTabs();
        renderMain();
      };
    });
  }

  function renderCardItem(c, opts = {}) {
    const snap = state.snapshot || {};
    const conflictTarget = c.conflict_with
      ? (snap.cards || []).find(x => x.id === c.conflict_with)
      : null;

    const tagsHtml = (c.tags || []).map(t => '<span class="tag">#' + esc(t) + '</span>').join('');
    const scoreBadge = opts.score != null
      ? '<span class="tag">' + esc(opts.channel || 'hybrid') + ' ' + Number(opts.score).toFixed(2) + '</span>'
      : '';

    const conflictBox = c.conflict_with
      ? '<div class="conflict-box"><strong>与已有记忆冲突 (' + esc(c.conflict_with) + '):</strong> ' +
        (conflictTarget ? esc(conflictTarget.title + ' — ' + conflictTarget.body.slice(0, 140)) : '请核对原卡片') +
        '<br><span class="muted">点击「采纳」将生效本条并自动把原卡片软标记为已取代 (可随时还原).</span></div>'
      : '';

    const hashAttr = ' data-hash="' + esc(c.content_hash || '') + '"';
    const conflictHashAttr = c.conflict_with
      ? (conflictTarget
        ? ' data-conflict-hash="' + esc(conflictTarget.content_hash || '') + '"'
        : ' data-conflict-missing="1"')
      : '';
    const actions = [];
    if (c.status === 'pending_review') {
      actions.push('<button class="btn sm ok" data-act="approve" data-id="' + esc(c.id) + '"' + hashAttr + conflictHashAttr + '>采纳生效</button>');
      actions.push('<button class="btn sm" data-act="reject" data-id="' + esc(c.id) + '"' + hashAttr + '>忽略归档</button>');
    } else if (c.status === 'active') {
      actions.push('<button class="btn sm" data-act="archive" data-id="' + esc(c.id) + '"' + hashAttr + '>标记过时/归档</button>');
    } else {
      actions.push('<button class="btn sm ok" data-act="restore" data-id="' + esc(c.id) + '"' + hashAttr + '>还原生效</button>');
    }
    actions.push('<button class="btn sm" data-act="edit" data-id="' + esc(c.id) + '"' + hashAttr + '>编辑</button>');
    actions.push('<button class="btn sm danger" data-act="delete" data-id="' + esc(c.id) + '"' + hashAttr + '>彻底删除</button>');

    const selectable = Boolean(opts.selectable);
    const isSelected = selectable && state.selectedIds.has(c.id);
    const typeLabel = TYPE_LABELS[c.type] || c.type;
    const statusLabel = STATUS_LABELS[c.status] || c.status;
    const sourceLabel = SOURCE_LABELS[c.source] || c.source;
    const impNum = Number(c.importance || 3);
    const recallNum = Number(c.recall_count || 0);
    const showRecallBadge = recallNum > 0 || state.sort.by === 'recall_count' || state.sort.by === 'last_recalled_at';
    const timeTooltip =
      '首次添加: ' + formatDateTime(c.created_at) +
      '\n最近修改: ' + formatDateTime(c.updated_at) +
      (c.last_recalled_at ? ('\n最近召回: ' + formatDateTime(c.last_recalled_at)) : '');
    let displayTimeText = formatDateTime(c.updated_at);
    if (state.sort.by === 'created_at') {
      displayTimeText = '添加 ' + formatDateTime(c.created_at);
    } else if (state.sort.by === 'last_recalled_at') {
      displayTimeText = c.last_recalled_at ? ('召回 ' + formatDateTime(c.last_recalled_at)) : '尚未召回';
    }
    const checkboxHtml = selectable
      ? '<input type="checkbox" class="card-select-cb" data-select-id="' + esc(c.id) + '" aria-label="选择记忆卡片"' + (isSelected ? ' checked' : '') + ' />'
      : '';

    return (
      '<div class="card' + (c.conflict_with ? ' conflict' : '') + (isSelected ? ' selected' : '') + '" data-card-id="' + esc(c.id) + '">' +
        '<div class="card-head">' +
          '<div class="card-head-left">' +
            checkboxHtml +
            '<div class="card-title">' + esc(c.title) + '</div>' +
          '</div>' +
          '<span class="muted mono" style="white-space:nowrap;flex:none;" title="' + esc(timeTooltip) + '">' + esc(displayTimeText) + '</span>' +
        '</div>' +
        '<div class="card-meta">' +
          '<span class="tag">' + esc(c.scope === 'project' ? ('项目:' + c.project_key) : '全局') + '</span>' +
          '<span class="tag">' + esc(typeLabel) + '</span>' +
          '<span class="tag ' + esc(c.source) + '">' + esc(sourceLabel) + '</span>' +
          '<span class="tag ' + esc(c.status) + '">' + esc(statusLabel) + '</span>' +
          '<span class="tag">重要度 ' + impNum + '</span>' +
          (showRecallBadge ? '<span class="tag">召回 ' + recallNum + ' 次</span>' : '') +
          scoreBadge +
          tagsHtml +
        '</div>' +
        '<div class="card-body">' + esc(c.body) + '</div>' +
        conflictBox +
        (c.superseded_by ? '<div class="muted mono" style="margin-top:6px;">已被取代 -> ' + esc(c.superseded_by) + '</div>' : '') +
        '<div class="card-actions">' + actions.join('') + '</div>' +
      '</div>'
    );
  }

  function renderBatchBarHtml(visibleCards) {
    if (!visibleCards || visibleCards.length === 0) return '';
    const selectedCards = visibleCards.filter(c => state.selectedIds.has(c.id));
    const selCount = selectedCards.length;
    const totalCount = visibleCards.length;
    const allChecked = selCount > 0 && selCount === totalCount;
    const canApprove = selectedCards.some(c => c.status === 'pending_review');
    const canArchive = selectedCards.some(c => c.status === 'active' || c.status === 'pending_review');
    const canRestore = selectedCards.some(c => c.status === 'archived' || c.status === 'superseded');

    const actionBtns = [];
    if (canApprove) {
      actionBtns.push('<button class="btn sm ok" id="batchApproveBtn">批量采纳 (' + selectedCards.filter(c => c.status === 'pending_review').length + ')</button>');
    }
    if (canArchive) {
      actionBtns.push('<button class="btn sm" id="batchArchiveBtn">批量归档 (' + selectedCards.filter(c => c.status === 'active' || c.status === 'pending_review').length + ')</button>');
    }
    if (canRestore) {
      actionBtns.push('<button class="btn sm ok" id="batchRestoreBtn">批量还原 (' + selectedCards.filter(c => c.status === 'archived' || c.status === 'superseded').length + ')</button>');
    }
    actionBtns.push('<button class="btn sm danger" id="batchDeleteBtn"' + (selCount === 0 ? ' disabled' : '') + '>批量彻底删除' + (selCount > 0 ? (' (' + selCount + ')') : '') + '</button>');

    return (
      '<div class="batch-bar' + (selCount > 0 ? ' has-selection' : '') + '" id="batchBar">' +
        '<div class="batch-group">' +
          '<label class="batch-master" title="点击全选或取消全选当前列表">' +
            '<input type="checkbox" id="batchMasterCb"' + (allChecked ? ' checked' : '') + ' />' +
            '<span>全选</span>' +
          '</label>' +
          '<button class="btn sm" id="batchInvertBtn">反选</button>' +
          '<button class="btn sm" id="batchClearBtn"' + (selCount === 0 ? ' disabled' : '') + '>取消选择</button>' +
          '<span class="batch-count">已选 ' + selCount + ' / ' + totalCount + ' 项</span>' +
        '</div>' +
        '<div class="batch-group">' + actionBtns.join('') + '</div>' +
      '</div>'
    );
  }

  function bindSelectionAndBatch(container, listEl, visibleCards) {
    const visibleIds = visibleCards.map(c => c.id);
    const byId = new Map(visibleCards.map(c => [c.id, c]));

    const syncSelectionUi = () => {
      const slot = container.querySelector('#batchBarSlot');
      if (slot) {
        slot.innerHTML = renderBatchBarHtml(visibleCards);
        bindBarControls();
      }
      listEl.querySelectorAll('.card-select-cb').forEach(cb => {
        const id = cb.dataset.selectId;
        const checked = state.selectedIds.has(id);
        cb.checked = checked;
        const cardEl = cb.closest('.card');
        if (cardEl) cardEl.classList.toggle('selected', checked);
      });
    };

    const runBatchStatus = async (targetCards, nextStatus, { promoteToManual = false, label = '处理' } = {}) => {
      if (!targetCards.length || state.busy) return;
      state.busy = true;
      try {
        const allCards = state.snapshot?.cards || [];
        const items = targetCards.map(c => {
          const item = { id: c.id, expectedContentHash: c.content_hash || '' };
          if (promoteToManual && c.conflict_with) {
            const target = allCards.find(x => x.id === c.conflict_with);
            if (target) item.expectedConflictContentHash = target.content_hash || '';
            else item.allowMissingConflictTarget = true;
          }
          return item;
        });
        const res = await apiPost('/api/cards/batch-status', {
          items,
          nextStatus,
          promoteToManual,
          reason: 'UI batch ' + nextStatus,
        });
        const okCount = (res.succeeded || []).length;
        const failCount = (res.failed || []).length;
        for (const id of (res.succeeded || [])) state.selectedIds.delete(id);
        showToast(failCount > 0 ? ('已' + label + ' ' + okCount + ' 项, 跳过 ' + failCount + ' 项') : ('已' + label + ' ' + okCount + ' 项'));
        await loadSnapshot();
      } catch (err) {
        showToast('批量' + label + '失败: ' + err.message);
      } finally {
        state.busy = false;
      }
    };

    const runBatchDelete = async targetCards => {
      if (!targetCards.length || state.busy) return;
      const ok = await askConfirmDialog({
        title: '确认批量彻底删除',
        message: '确认彻底删除选中的 ' + targetCards.length + ' 张记忆卡片?',
        subtext: '此操作将永久移除对应的 Markdown 文件且不可撤销.',
        confirmLabel: '确认删除 (' + targetCards.length + ')',
      });
      if (!ok) return;
      state.busy = true;
      try {
        const items = targetCards.map(c => ({ id: c.id, expectedContentHash: c.content_hash || '' }));
        const res = await apiPost('/api/cards/batch-delete', { items });
        const okCount = (res.succeeded || []).length;
        const failCount = (res.failed || []).length;
        for (const id of (res.succeeded || [])) state.selectedIds.delete(id);
        showToast(failCount > 0 ? ('已永久删除 ' + okCount + ' 项, 跳过 ' + failCount + ' 项') : ('已永久删除 ' + okCount + ' 项'));
        await loadSnapshot();
      } catch (err) {
        showToast('批量删除失败: ' + err.message);
      } finally {
        state.busy = false;
      }
    };

    const bindBarControls = () => {
      const bar = container.querySelector('#batchBar');
      if (!bar) return;
      const selectedCards = visibleCards.filter(c => state.selectedIds.has(c.id));
      const masterCb = bar.querySelector('#batchMasterCb');
      if (masterCb) {
        masterCb.indeterminate = selectedCards.length > 0 && selectedCards.length < visibleCards.length;
        masterCb.onchange = () => {
          const allCurrentlySelected = selectedCards.length === visibleCards.length && visibleCards.length > 0;
          if (!allCurrentlySelected) {
            for (const id of visibleIds) state.selectedIds.add(id);
          } else {
            for (const id of visibleIds) state.selectedIds.delete(id);
          }
          syncSelectionUi();
        };
      }
      const invertBtn = bar.querySelector('#batchInvertBtn');
      if (invertBtn) {
        invertBtn.onclick = () => {
          for (const id of visibleIds) {
            if (state.selectedIds.has(id)) state.selectedIds.delete(id);
            else state.selectedIds.add(id);
          }
          syncSelectionUi();
        };
      }
      const clearBtn = bar.querySelector('#batchClearBtn');
      if (clearBtn) {
        clearBtn.onclick = () => {
          for (const id of visibleIds) state.selectedIds.delete(id);
          state.lastSelectedId = '';
          syncSelectionUi();
        };
      }
      const approveBtn = bar.querySelector('#batchApproveBtn');
      if (approveBtn) {
        approveBtn.onclick = () => runBatchStatus(
          selectedCards.filter(c => c.status === 'pending_review'),
          'active',
          { promoteToManual: true, label: '采纳' },
        );
      }
      const archiveBtn = bar.querySelector('#batchArchiveBtn');
      if (archiveBtn) {
        archiveBtn.onclick = () => runBatchStatus(
          selectedCards.filter(c => c.status === 'active' || c.status === 'pending_review'),
          'archived',
          { label: '归档' },
        );
      }
      const restoreBtn = bar.querySelector('#batchRestoreBtn');
      if (restoreBtn) {
        restoreBtn.onclick = () => runBatchStatus(
          selectedCards.filter(c => c.status === 'archived' || c.status === 'superseded'),
          'active',
          { label: '还原' },
        );
      }
      const deleteBtn = bar.querySelector('#batchDeleteBtn');
      if (deleteBtn) {
        deleteBtn.onclick = () => runBatchDelete(selectedCards);
      }
    };

    listEl.querySelectorAll('.card-select-cb').forEach(cb => {
      cb.onclick = e => {
        const id = cb.dataset.selectId;
        if (!id || !byId.has(id)) return;
        const shouldCheck = cb.checked;
        if (e.shiftKey && state.lastSelectedId && visibleIds.includes(state.lastSelectedId)) {
          const a = visibleIds.indexOf(state.lastSelectedId);
          const b = visibleIds.indexOf(id);
          const [start, end] = a <= b ? [a, b] : [b, a];
          for (let i = start; i <= end; i++) {
            if (shouldCheck) state.selectedIds.add(visibleIds[i]);
            else state.selectedIds.delete(visibleIds[i]);
          }
        } else {
          if (shouldCheck) state.selectedIds.add(id);
          else state.selectedIds.delete(id);
        }
        state.lastSelectedId = id;
        syncSelectionUi();
      };
    });

    syncSelectionUi();
  }

  function bindCardActions(root) {
    root.querySelectorAll('[data-act]').forEach(btn => {
      btn.onclick = async () => {
        const act = btn.dataset.act;
        const id = btn.dataset.id;
        const card = (state.snapshot?.cards || []).find(x => x.id === id);
        const expectedContentHash = btn.dataset.hash || card?.content_hash || '';
        if (act === 'edit') {
          if (card) openEditModal(card);
          return;
        }
        try {
          if (act === 'approve') {
            const expectedConflictContentHash = btn.dataset.conflictHash || '';
            const allowMissingConflictTarget = btn.dataset.conflictMissing === '1';
            await apiPost('/api/card/status', {
              id,
              expectedContentHash,
              ...(expectedConflictContentHash ? { expectedConflictContentHash } : {}),
              ...(allowMissingConflictTarget ? { allowMissingConflictTarget: true } : {}),
              nextStatus: 'active',
              promoteToManual: true,
              reason: 'UI approved',
            });
            showToast('已采纳生效');
          } else if (act === 'reject' || act === 'archive') {
            await apiPost('/api/card/status', {
              id,
              expectedContentHash,
              nextStatus: 'archived',
              reason: 'UI archived',
            });
            showToast('已软归档 (可随时还原)');
          } else if (act === 'restore') {
            await apiPost('/api/card/status', {
              id,
              expectedContentHash,
              nextStatus: 'active',
              reason: 'UI restored',
            });
            showToast('已还原生效');
          } else if (act === 'delete') {
            const titleText = card?.title ? ('「' + card.title + '」') : '该记忆卡片';
            const ok = await askConfirmDialog({
              title: '确认彻底删除',
              message: '确认彻底删除 ' + titleText + '?',
              subtext: '此操作将永久移除对应的 Markdown 文件且不可撤销.',
              confirmLabel: '确认彻底删除',
            });
            if (!ok) return;
            await apiPost('/api/card/delete', { id, expectedContentHash });
            state.selectedIds.delete(id);
            showToast('已永久删除');
          }
          await loadSnapshot();
        } catch (err) {
          showToast('操作失败: ' + err.message);
        }
      };
    });
  }

  function renderLibraryView(root) {
    const snap = state.snapshot || {};
    const curPk = snap.activeProject?.projectKey || '';
    const stats = snap.stats || { byStatus: {}, bySource: {} };

    const filteredCards = (snap.cards || []).filter(c => {
      if (state.filters.status !== 'all' && c.status !== state.filters.status) return false;
      if (state.filters.type !== 'all' && c.type !== state.filters.type) return false;
      if (state.filters.source !== 'all' && c.source !== state.filters.source) return false;
      if (state.filters.scope === 'global' && c.scope !== 'global') return false;
      if (state.filters.scope === 'project' && (c.scope !== 'project' || (curPk && c.project_key !== curPk))) return false;
      if (state.filters.importance === 'low' && Number(c.importance || 3) > 2) return false;
      if (state.filters.importance === 'high' && Number(c.importance || 3) < 3) return false;
      return true;
    });
    const cards = sortCards(filteredCards);

    const showingSearch = Array.isArray(state.searchResults);
    const visibleCards = showingSearch ? state.searchResults.map(r => r.card).filter(Boolean) : cards;

    root.innerHTML =
      renderConfigErrorBanner() +
      '<div class="stat-grid">' +
        '<div class="stat-box"><div class="stat-num">' + (stats.byStatus?.active || 0) + '</div><div class="stat-lbl">生效记忆</div></div>' +
        '<div class="stat-box"><div class="stat-num">' + (stats.byStatus?.pending_review || 0) + '</div><div class="stat-lbl">待确认 / 冲突</div></div>' +
        '<div class="stat-box"><div class="stat-num">' + (stats.embedded || 0) + '/' + ((stats.byStatus?.active || 0) + (stats.byStatus?.pending_review || 0)) + '</div><div class="stat-lbl">已向量化</div></div>' +
        '<div class="stat-box"><div class="stat-num">' + (stats.byStatus?.superseded || 0) + '</div><div class="stat-lbl">历史已取代</div></div>' +
      '</div>' +
      '<div class="toolbar">' +
        '<input type="text" id="libSearchInput" class="grow" placeholder="测试混合检索 (BM25 + Qwen3 向量)..." value="' + esc(state.searchQuery) + '" />' +
        '<button class="btn primary" id="libSearchBtn">检索</button>' +
        (showingSearch ? '<button class="btn" id="libClearSearchBtn">清除检索</button>' : '') +
        '<button class="btn ok" id="newCardBtn">+ 新建记忆</button>' +
      '</div>' +
      '<div class="toolbar">' +
        '<select id="fScope"><option value="all">全部范围</option><option value="global">仅全局</option><option value="project">仅当前项目</option></select>' +
        '<select id="fStatus"><option value="active">生效中</option><option value="pending_review">待确认</option><option value="superseded">已取代</option><option value="archived">已归档</option><option value="all">全部状态</option></select>' +
        '<select id="fType"><option value="all">全部分类</option><option value="user">个人偏好</option><option value="feedback">协作纠偏</option><option value="project">项目决策</option><option value="dead_end">排错踩坑</option><option value="reference">外部参考</option></select>' +
        '<select id="fSource"><option value="all">全部来源</option><option value="auto">自动提炼</option><option value="explicit">显式写入</option><option value="manual_ui">手动编辑</option></select>' +
        '<select id="fImportance"><option value="all">全部重要度</option><option value="low">低重要度 (1-2)</option><option value="high">中高重要度 (3-5)</option></select>' +
        '<select id="fSortBy" aria-label="排序依据">' +
          '<option value="updated_at">按修改时间</option>' +
          '<option value="created_at">按首次添加时间</option>' +
          '<option value="importance">按重要度</option>' +
          '<option value="recall_count">按召回次数</option>' +
          '<option value="last_recalled_at">按最近召回时间</option>' +
          '<option value="title">按标题</option>' +
          '<option value="type">按分类</option>' +
          '<option value="source">按来源</option>' +
        '</select>' +
        '<button class="btn sm" id="fSortDirBtn" type="button" title="切换升序/降序">' + (state.sort.dir === 'asc' ? '↑ 升序' : '↓ 降序') + '</button>' +
      '</div>' +
      '<div id="batchBarSlot"></div>' +
      '<div id="cardListArea"></div>';

    bindBannerActions(root);
    root.querySelector('#fScope').value = state.filters.scope;
    root.querySelector('#fStatus').value = state.filters.status;
    root.querySelector('#fType').value = state.filters.type;
    root.querySelector('#fSource').value = state.filters.source;
    root.querySelector('#fImportance').value = state.filters.importance;
    root.querySelector('#fSortBy').value = state.sort.by;

    ['fScope', 'fStatus', 'fType', 'fSource', 'fImportance'].forEach(id => {
      root.querySelector('#' + id).onchange = e => {
        const map = { fScope: 'scope', fStatus: 'status', fType: 'type', fSource: 'source', fImportance: 'importance' };
        state.filters[map[id]] = e.target.value;
        state.searchResults = null;
        clearSelection();
        renderMain();
      };
    });

    const textSortKeys = new Set(['title', 'type', 'source']);
    root.querySelector('#fSortBy').onchange = e => {
      const nextBy = e.target.value;
      const wasText = textSortKeys.has(state.sort.by);
      const isText = textSortKeys.has(nextBy);
      if (wasText !== isText) {
        state.sort.dir = isText ? 'asc' : 'desc';
      }
      state.sort.by = nextBy;
      state.lastSelectedId = '';
      renderMain();
    };
    root.querySelector('#fSortDirBtn').onclick = () => {
      state.sort.dir = state.sort.dir === 'asc' ? 'desc' : 'asc';
      state.lastSelectedId = '';
      renderMain();
    };

    const doSearch = async () => {
      const q = root.querySelector('#libSearchInput').value.trim();
      state.searchQuery = q;
      clearSelection();
      if (!q) {
        state.searchResults = null;
        return renderMain();
      }
      try {
        const res = await apiPost('/api/search', {
          query: q,
          scope: state.filters.scope,
          projectKey: curPk,
          statuses: state.filters.status === 'all'
            ? ['active', 'pending_review', 'superseded', 'archived']
            : [state.filters.status],
          limit: 12,
        });
        state.searchResults = res.results || [];
        renderMain();
      } catch (err) {
        showToast('检索失败: ' + err.message);
      }
    };

    root.querySelector('#libSearchBtn').onclick = doSearch;
    root.querySelector('#libSearchInput').onkeydown = e => { if (e.key === 'Enter') doSearch(); };
    const clr = root.querySelector('#libClearSearchBtn');
    if (clr) clr.onclick = () => { state.searchQuery = ''; state.searchResults = null; clearSelection(); renderMain(); };
    root.querySelector('#newCardBtn').onclick = () => openEditModal(null);

    const listEl = root.querySelector('#cardListArea');
    if (showingSearch) {
      if (state.searchResults.length === 0) {
        listEl.innerHTML = '<div class="empty">未命中超过静默门槛的记忆 (零噪音放行).</div>';
      } else {
        listEl.innerHTML = state.searchResults.map(r => renderCardItem(r.card, { score: r.score, channel: r.channel, selectable: true })).join('');
      }
    } else if (cards.length === 0) {
      listEl.innerHTML = '<div class="empty">当前筛选条件下暂无记忆卡片.</div>';
    } else {
      listEl.innerHTML = cards.map(c => renderCardItem(c, { selectable: true })).join('');
    }
    bindCardActions(listEl);
    bindSelectionAndBatch(root, listEl, visibleCards);
  }

  function renderSessionView(root) {
    const snap = state.snapshot || {};
    const inj = snap.sessionInjections || [];
    const proj = snap.activeProject;
    const budget = snap.sessionBudget || { total_chars: 0 };

    root.innerHTML =
      renderConfigErrorBanner() +
      '<div class="card">' +
        '<div class="card-title">当前会话上下文</div>' +
        '<div class="muted" style="margin-top:4px;">' +
          '当前项目: <span class="mono">' + esc(proj ? (proj.displayName + ' (' + proj.projectKey + ')') : '无活跃工作区 (仅全局)') + '</span><br>' +
          '已注入字符预算: <span class="mono">' + (budget.total_chars || 0) + ' / ' + (snap.config?.retrieval?.maxCharsPerSession || 12000) + '</span>' +
        '</div>' +
      '</div>' +
      (inj.length === 0
        ? '<div class="empty">本会话尚未触发自动记忆召回 (新对话发送消息后此处会实时显示命中的卡片).</div>'
        : inj.map(item => {
            const fullCard = (snap.cards || []).find(c => c.id === item.card_id);
            if (fullCard) return renderCardItem(fullCard, { score: item.score, channel: item.channel });
            return '<div class="card"><div class="card-title">' + esc(item.title || item.card_id) + '</div><div class="muted mono">' + esc(item.channel) + ' | ' + esc(formatDateTime(item.injected_at)) + '</div></div>';
          }).join(''));
    bindBannerActions(root);
    bindCardActions(root);
  }

  function renderPendingView(root) {
    const snap = state.snapshot || {};
    const pending = (snap.cards || []).filter(c => c.status === 'pending_review');
    root.innerHTML =
      renderConfigErrorBanner() +
      '<div id="batchBarSlot"></div>' +
      '<div id="pendingListArea">' +
        (pending.length === 0
          ? '<div class="empty">暂无冲突待确认记忆 (全自动模式下仅与手动记忆冲突的条目会进入此处).</div>'
          : pending.map(c => renderCardItem(c, { selectable: true })).join('')) +
      '</div>';
    bindBannerActions(root);
    const listEl = root.querySelector('#pendingListArea');
    bindCardActions(listEl);
    bindSelectionAndBatch(root, listEl, pending);
  }

  function renderCompactSearchView(root) {
    const snap = state.snapshot || {};
    const curPk = snap.activeProject?.projectKey || '';
    const results = Array.isArray(state.searchResults) ? state.searchResults : [];

    root.innerHTML =
      renderConfigErrorBanner() +
      '<div class="toolbar">' +
        '<input type="text" id="qSearch" class="grow" placeholder="输入关键词或语义句测试检索..." value="' + esc(state.searchQuery) + '" />' +
        '<button class="btn primary" id="qSearchBtn">搜索</button>' +
        '<button class="btn ok" id="qNewBtn">+ 新建</button>' +
      '</div>' +
      '<div id="qResults">' +
        (state.searchResults === null
          ? '<div class="empty">输入内容测试本地 Qwen3 向量 + BM25 混合召回, 或点击「+ 新建」手动录入卡片.</div>'
          : (results.length === 0
            ? '<div class="empty">无命中 (被静默防噪门槛拦截).</div>'
            : results.map(r => renderCardItem(r.card, { score: r.score, channel: r.channel })).join(''))) +
      '</div>';

    bindBannerActions(root);
    const run = async () => {
      const q = root.querySelector('#qSearch').value.trim();
      state.searchQuery = q;
      if (!q) { state.searchResults = null; return renderMain(); }
      try {
        const res = await apiPost('/api/search', {
          query: q,
          scope: 'all',
          projectKey: curPk,
          statuses: ['active'],
          limit: 8,
        });
        state.searchResults = res.results || [];
        renderMain();
      } catch (err) {
        showToast('检索失败: ' + err.message);
      }
    };
    root.querySelector('#qSearchBtn').onclick = run;
    root.querySelector('#qSearch').onkeydown = e => { if (e.key === 'Enter') run(); };
    root.querySelector('#qNewBtn').onclick = () => openEditModal(null);
    bindCardActions(root.querySelector('#qResults'));
  }

  function renderProfileView(root) {
    const snap = state.snapshot || {};
    root.innerHTML =
      renderConfigErrorBanner() +
      '<div class="card">' +
        '<div class="card-title">常驻个人画像 (global/profile.md)</div>' +
        '<div class="muted" style="margin:4px 0 8px;">新会话启动时自动注入 (建议 <= 900 字, 写稳定偏好、硬件与核心习惯).</div>' +
        '<textarea id="profileInput" rows="10">' + esc(snap.profile || '') + '</textarea>' +
        '<div style="display:flex;justify-content:flex-end;margin-top:10px;">' +
          '<button class="btn primary" id="saveProfileBtn">保存常驻画像</button>' +
        '</div>' +
      '</div>';
    bindBannerActions(root);
    root.querySelector('#saveProfileBtn').onclick = async () => {
      try {
        await apiPost('/api/profile/save', { content: root.querySelector('#profileInput').value });
        showToast('常驻画像已保存');
        await loadSnapshot();
      } catch (err) {
        showToast('保存失败: ' + err.message);
      }
    };
  }

  function renderDreamView(root) {
    const snap = state.snapshot || {};
    const queue = snap.queue || { counts: {}, latestErrors: [] };
    const runs = snap.dreamRuns || [];

    root.innerHTML =
      renderConfigErrorBanner() +
      '<div class="grid-2">' +
        '<div class="card">' +
          '<div class="card-title">Dreaming 定时整理</div>' +
          '<div class="muted" style="margin:6px 0 10px;">合并重复自动卡片、将相对时间转为绝对日期、软标记过期事实并压缩目录索引. 绝不静默删改手动记忆.</div>' +
          '<button class="btn primary" id="runDreamBtn">立即执行一次 Dreaming</button>' +
        '</div>' +
        '<div class="card">' +
          '<div class="card-title">索引与后台队列</div>' +
          '<div class="muted mono" style="margin:6px 0 10px;">' +
            '待提炼: ' + (queue.counts?.pending || 0) + ' | 运行中: ' + (queue.counts?.running || 0) +
            ' | 待重试: ' + (queue.counts?.retry_wait || 0) + ' | 失败: ' + (queue.counts?.dead_letter || 0) +
          '</div>' +
          '<div style="display:flex;gap:8px;flex-wrap:wrap;">' +
            '<button class="btn" id="rebuildIdxBtn">从 Markdown 重建索引</button>' +
            '<button class="btn" id="retryQueueBtn">重试失败队列</button>' +
          '</div>' +
        '</div>' +
      '</div>' +
      '<div class="card">' +
        '<div class="card-title">近期 Dreaming 历史</div>' +
        (runs.length === 0
          ? '<div class="empty">尚未运行过 Dreaming.</div>'
          : runs.map(r => '<div style="padding:8px 0;border-bottom:1px solid var(--fm-border);"><div class="mono">' + esc(formatDateTime(r.started_at)) + ' | ' + esc(r.status) + '</div><div class="muted" style="font-size:11.5px;">' + esc(r.summary_json) + '</div></div>').join('')) +
      '</div>';

    bindBannerActions(root);
    root.querySelector('#runDreamBtn').onclick = async () => {
      showToast('正在运行 Dreaming 整理...');
      try {
        await apiPost('/api/dream/run', {});
        showToast('Dreaming 整理完成');
        await loadSnapshot();
      } catch (err) {
        showToast('Dreaming 失败: ' + err.message);
      }
    };
    root.querySelector('#rebuildIdxBtn').onclick = async () => {
      try {
        const res = await apiPost('/api/index/rebuild', {});
        showToast('已重建索引: 扫描 ' + (res.total || 0) + ' 张卡片');
        await loadSnapshot();
      } catch (err) {
        showToast('重建失败: ' + err.message);
      }
    };
    root.querySelector('#retryQueueBtn').onclick = async () => {
      try {
        const res = await apiPost('/api/queue/retry', {});
        showToast('已重新入队 ' + (res.requeued || 0) + ' 个任务');
        await loadSnapshot();
      } catch (err) {
        showToast('操作失败: ' + err.message);
      }
    };
  }

  function renderSettingsView(root) {
    const snap = state.snapshot || {};
    const cfg = snap.config || {};
    const llm = cfg.llm || {};
    const agy = llm.agy || {};
    const emb = cfg.embedding || {};
    const dream = cfg.dreaming || {};

    root.innerHTML =
      renderConfigErrorBanner() +
      '<div class="card">' +
        '<div class="card-title">写入与后台提炼模型设置</div>' +
        '<div class="grid-2" style="margin-top:8px;">' +
          '<label class="check-row"><input type="checkbox" id="sEnabled"' + (cfg.enabled !== false ? ' checked' : '') + ' /> 启用记忆插件总开关</label>' +
          '<label class="check-row"><input type="checkbox" id="sDreamEnabled"' + (dream.enabled !== false ? ' checked' : '') + ' /> 启用低频自动 Dreaming 整理</label>' +
        '</div>' +
        '<div style="margin-top:2px;">' +
          '<label class="check-row"><input type="checkbox" id="sAllowAutoDeadEnd"' + (cfg.extraction?.allowAutoDeadEnd === true ? ' checked' : '') + ' /> 允许后台自动提炼「排错踩坑」类 (默认关闭, 仅保留对话里手动要求记住的大坑)</label>' +
        '</div>' +
        '<div class="grid-2" style="margin-top:8px;">' +
          '<div class="form-row"><label>后台提炼后端</label>' +
            '<select id="sLlmProvider" style="width:100%;"><option value="agy">Antigravity 额度 (默认)</option><option value="openai">自定义 OpenAI 兼容 API</option><option value="off">关闭后台自动提炼</option></select>' +
          '</div>' +
          '<div class="form-row"><label>自动提炼最低重要度 (过滤碎条)</label>' +
            '<select id="sMinImportance" style="width:100%;">' +
              '<option value="3">>= 3 (推荐, 仅留高价值记忆)</option>' +
              '<option value="4">>= 4 (极简, 仅留核心决策与大坑)</option>' +
              '<option value="2">>= 2 (宽松)</option>' +
            '</select>' +
          '</div>' +
        '</div>' +
        '<div class="grid-2">' +
          '<div class="form-row"><label>提炼节流门槛 (累积轮次)</label>' +
            '<select id="sMinTurns" style="width:100%;">' +
              '<option value="3">每 3 轮或空闲 3 分钟 (推荐)</option>' +
              '<option value="5">每 5 轮或空闲 3 分钟 (更省额度)</option>' +
              '<option value="1">每 1 轮立即提炼 (不节流)</option>' +
            '</select>' +
          '</div>' +
          '<div class="form-row"><label>Dreaming 自动记忆软上限</label>' +
            '<select id="sMaxAutoCards" style="width:100%;">' +
              '<option value="40">每范围约 40 条 (推荐)</option>' +
              '<option value="25">每范围约 25 条 (极简)</option>' +
              '<option value="60">每范围约 60 条 (宽松)</option>' +
            '</select>' +
          '</div>' +
        '</div>' +
        '<div class="grid-2">' +
          '<div class="form-row"><label>Antigravity 提炼模型</label>' +
            '<select id="sExtractModel" style="width:100%;">' +
              '<option value="gemini-helium-medium">Gemini Helium (Medium) - 推荐</option>' +
              '<option value="gemini-helium-low">Gemini Helium (Low)</option>' +
              '<option value="gemini-4-neon-low">Gemini Neon (Low)</option>' +
              '<option value="gemini-4-neon-medium">Gemini Neon (Medium)</option>' +
              '<option value="gemini-4-hydrogen-low">Gemini Hydrogen (Low)</option>' +
            '</select>' +
          '</div>' +
          '<div class="form-row"><label>Antigravity Dreaming 模型</label>' +
            '<select id="sDreamModel" style="width:100%;">' +
              '<option value="gemini-helium-medium">Gemini Helium (Medium) - 推荐</option>' +
              '<option value="gemini-4-neon-low">Gemini Neon (Low)</option>' +
              '<option value="gemini-4-neon-medium">Gemini Neon (Medium)</option>' +
              '<option value="gemini-helium-low">Gemini Helium (Low)</option>' +
            '</select>' +
          '</div>' +
        '</div>' +
        '<div class="grid-2">' +
          '<div class="form-row"><label>HuggingFace 下载镜像 (留空走默认)</label>' +
            '<input type="text" id="sHfEndpoint" style="width:100%;" placeholder="https://hf-mirror.com" value="' + esc(emb.hfEndpoint || '') + '" />' +
          '</div>' +
          '<div class="form-row"><label>网络代理 (auto 自动读系统代理)</label>' +
            '<input type="text" id="sProxyUrl" style="width:100%;" value="' + esc(emb.proxyUrl ?? 'auto') + '" />' +
          '</div>' +
        '</div>' +
        '<div class="form-row"><label>本地 ONNX 推理线程上限 (1-32, 默认 4 线程静音防满载)</label>' +
          '<input type="number" id="sNumThreads" min="1" max="32" step="1" style="width:100%;" value="' + esc(emb.numThreads ?? 4) + '" />' +
        '</div>' +
        '<div class="form-row"><label>隐私排除项目 (每行一个项目路径或 project_key, 名单内不跑后台提炼)</label>' +
          '<textarea id="sExcluded" rows="3">' + esc((cfg.privacy?.excludedProjects || []).join('\n')) + '</textarea>' +
        '</div>' +
        '<div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;margin-top:8px;">' +
          '<span class="muted mono">数据目录: ' + esc(snap.dataDir || '') + '</span>' +
          '<button class="btn primary" id="saveSettingsBtn">保存设置</button>' +
        '</div>' +
      '</div>';

    bindBannerActions(root);
    root.querySelector('#sLlmProvider').value = llm.provider || 'agy';
    root.querySelector('#sMinImportance').value = String(cfg.extraction?.minImportance ?? 3);
    root.querySelector('#sMinTurns').value = String(cfg.extraction?.minNewUserTurns ?? 3);
    root.querySelector('#sMaxAutoCards').value = String(dream.maxActiveAutoCards ?? 40);
    root.querySelector('#sExtractModel').value = agy.extractModel || 'gemini-helium-medium';
    root.querySelector('#sDreamModel').value = agy.dreamModel || 'gemini-helium-medium';

    root.querySelector('#saveSettingsBtn').onclick = async () => {
      try {
        const excluded = root.querySelector('#sExcluded').value
          .split(/\r?\n/).map(s => s.trim()).filter(Boolean);
        await apiPost('/api/settings/save', {
          enabled: root.querySelector('#sEnabled').checked,
          writeMode: 'auto',
          dreaming: {
            enabled: root.querySelector('#sDreamEnabled').checked,
            maxActiveAutoCards: Number(root.querySelector('#sMaxAutoCards').value) || 40,
          },
          extraction: {
            minImportance: Number(root.querySelector('#sMinImportance').value) || 3,
            minNewUserTurns: Number(root.querySelector('#sMinTurns').value) || 3,
            allowAutoDeadEnd: root.querySelector('#sAllowAutoDeadEnd').checked,
          },
          llm: {
            provider: root.querySelector('#sLlmProvider').value,
            agy: {
              extractModel: root.querySelector('#sExtractModel').value,
              dreamModel: root.querySelector('#sDreamModel').value,
            },
          },
          embedding: {
            hfEndpoint: root.querySelector('#sHfEndpoint').value.trim(),
            proxyUrl: root.querySelector('#sProxyUrl').value.trim(),
            numThreads: Math.max(1, Math.min(32, Math.trunc(Number(root.querySelector('#sNumThreads').value) || 4))),
          },
          privacy: { excludedProjects: excluded },
        });
        showToast('设置已保存并立即生效');
        await loadSnapshot();
      } catch (err) {
        showToast('保存失败: ' + err.message);
      }
    };
  }

  function renderMain() {
    const root = document.getElementById('mainView');
    if (state.tab === 'library') renderLibraryView(root);
    else if (state.tab === 'session') renderSessionView(root);
    else if (state.tab === 'pending') renderPendingView(root);
    else if (state.tab === 'search') renderCompactSearchView(root);
    else if (state.tab === 'profile') renderProfileView(root);
    else if (state.tab === 'dream') renderDreamView(root);
    else if (state.tab === 'settings') renderSettingsView(root);
  }

  function openEditModal(card) {
    state.editingCard = card;
    const modal = document.getElementById('editModal');
    document.getElementById('modalTitle').textContent = card ? ('编辑记忆: ' + card.id) : '新建记忆卡片';
    document.getElementById('editTitle').value = card ? card.title : '';
    document.getElementById('editScope').value = card ? card.scope : (state.snapshot?.activeProject ? 'project' : 'global');
    document.getElementById('editType').value = card ? card.type : 'user';
    document.getElementById('editTags').value = card ? (card.tags || []).join(', ') : '';
    document.getElementById('editImportance').value = card ? card.importance : 4;
    document.getElementById('editBody').value = card ? card.body : '';
    const delBtn = document.getElementById('deleteEditBtn');
    if (delBtn) delBtn.style.display = card ? '' : 'none';
    modal.classList.add('open');
  }

  function closeEditModal() {
    document.getElementById('editModal').classList.remove('open');
    state.editingCard = null;
  }

  document.getElementById('closeModalBtn').onclick = closeEditModal;
  document.getElementById('cancelEditBtn').onclick = closeEditModal;
  document.getElementById('editModal').onclick = e => {
    if (e.target === e.currentTarget) closeEditModal();
  };
  document.getElementById('deleteEditBtn').onclick = async () => {
    const card = state.editingCard;
    if (!card || state.busy) return;
    const ok = await askConfirmDialog({
      title: '确认彻底删除',
      message: '确认彻底删除「' + (card.title || card.id) + '」?',
      subtext: '此操作将永久移除对应的 Markdown 文件且不可撤销.',
      confirmLabel: '确认彻底删除',
    });
    if (!ok) return;
    state.busy = true;
    try {
      await apiPost('/api/card/delete', {
        id: card.id,
        expectedContentHash: card.content_hash || '',
      });
      state.selectedIds.delete(card.id);
      closeEditModal();
      showToast('已永久删除');
      await loadSnapshot();
    } catch (err) {
      showToast('删除失败: ' + err.message);
    } finally {
      state.busy = false;
    }
  };

  document.getElementById('closeConfirmBtn').onclick = () => closeConfirmDialog(false);
  document.getElementById('cancelConfirmBtn').onclick = () => closeConfirmDialog(false);
  document.getElementById('acceptConfirmBtn').onclick = () => closeConfirmDialog(true);
  document.getElementById('confirmModal').onclick = e => {
    if (e.target === e.currentTarget) closeConfirmDialog(false);
  };
  document.addEventListener('keydown', e => {
    if (e.key !== 'Escape') return;
    if (confirmResolver) closeConfirmDialog(false);
    else if (document.getElementById('editModal')?.classList.contains('open')) closeEditModal();
  });
  document.getElementById('saveEditBtn').onclick = async () => {
    const title = document.getElementById('editTitle').value.trim();
    const body = document.getElementById('editBody').value.trim();
    const scope = document.getElementById('editScope').value;
    const type = document.getElementById('editType').value;
    const tags = document.getElementById('editTags').value.split(',').map(s => s.trim()).filter(Boolean);
    const importance = Number(document.getElementById('editImportance').value) || 4;
    const activePk = state.snapshot?.activeProject?.projectKey || '';
    if (scope === 'project' && !activePk && !state.editingCard?.project_key) {
      return showToast('当前无活跃工作区, 请选择「全局」归属');
    }
    try {
      await apiPost('/api/card/save', {
        id: state.editingCard?.id || '',
        expectedContentHash: state.editingCard?.content_hash || '',
        workspacePath: scope === 'project' ? (state.snapshot?.activeProject?.rootPath || '') : '',
        scope,
        project_key: scope === 'project' ? (state.editingCard?.project_key || activePk) : '',
        type,
        title,
        body,
        tags,
        importance,
        source: 'manual_ui',
        status: 'active',
      });
      closeEditModal();
      showToast('已保存记忆卡片');
      await loadSnapshot();
    } catch (err) {
      showToast('保存失败: ' + err.message);
    }
  };

  document.getElementById('refreshBtn').onclick = () => loadSnapshot();
  document.getElementById('embedPill').onclick = async () => {
    try {
      await apiPost('/api/model/warmup', {});
      showToast('已触发本地 Qwen3 ONNX 加载/重连');
      setTimeout(loadSnapshot, 1200);
    } catch (err) {
      showToast('触发失败: ' + err.message);
    }
  };

  if (window.sidecar && typeof window.sidecar.onWorkspaceChange === 'function') {
    window.sidecar.onWorkspaceChange(uris => {
      state.workspaceUris = Array.isArray(uris) ? uris : [];
      if (!isUserEditing()) loadSnapshot({ isAutoRefresh: true });
    });
  }
  loadSnapshot();
  setInterval(() => {
    if (!isUserEditing()) {
      loadSnapshot({ isAutoRefresh: true });
    }
  }, 15000);
})();
