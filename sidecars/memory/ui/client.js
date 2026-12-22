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

  const state = {
    tab: IS_FULL ? 'library' : 'session',
    snapshot: null,
    workspaceUris: [],
    conversationId: (window.sidecar && window.sidecar.conversationId) || '',
    filters: { scope: 'all', status: 'active', type: 'all', source: 'all' },
    searchQuery: '',
    searchResults: null,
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
    if (state.tab === 'profile' || state.tab === 'settings') return true;
    const ae = document.activeElement;
    if (ae && ['INPUT', 'TEXTAREA', 'SELECT'].includes(ae.tagName)) return true;
    return false;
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
    const modePill = document.getElementById('modePill');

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

    const mode = snap.config?.writeMode === '2b' ? '2b' : '2a';
    if (cfgErr) {
      modePill.className = 'pill warn clickable';
      modePill.textContent = '配置异常 (已保护熔断)';
    } else {
      modePill.className = 'pill accent';
      modePill.textContent = mode === '2a' ? '模式: 2A 全自动' : '模式: 2B 先审后入';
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
      actions.push('<button class="btn sm danger" data-act="reject" data-id="' + esc(c.id) + '"' + hashAttr + '>忽略归档</button>');
    } else if (c.status === 'active') {
      actions.push('<button class="btn sm" data-act="archive" data-id="' + esc(c.id) + '"' + hashAttr + '>标记过时/归档</button>');
    } else {
      actions.push('<button class="btn sm ok" data-act="restore" data-id="' + esc(c.id) + '"' + hashAttr + '>还原生效</button>');
      actions.push('<button class="btn sm danger" data-act="delete" data-id="' + esc(c.id) + '"' + hashAttr + '>彻底删除</button>');
    }
    actions.push('<button class="btn sm" data-act="edit" data-id="' + esc(c.id) + '"' + hashAttr + '>编辑</button>');

    return (
      '<div class="card' + (c.conflict_with ? ' conflict' : '') + '">' +
        '<div class="card-head">' +
          '<div class="card-title">' + esc(c.title) + '</div>' +
          '<span class="muted mono">' + esc(String(c.updated_at || '').slice(0, 10)) + '</span>' +
        '</div>' +
        '<div class="card-meta">' +
          '<span class="tag">' + esc(c.scope === 'project' ? ('项目:' + c.project_key) : '全局') + '</span>' +
          '<span class="tag">' + esc(c.type) + '</span>' +
          '<span class="tag ' + esc(c.source) + '">' + (c.source === 'auto' ? '自动提炼' : '手动/显式') + '</span>' +
          '<span class="tag ' + esc(c.status) + '">' + esc(c.status) + '</span>' +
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
            if (!confirm('确认彻底删除该 Markdown 卡片? 此操作不可撤销.')) return;
            await apiPost('/api/card/delete', { id, expectedContentHash });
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

    const cards = (snap.cards || []).filter(c => {
      if (state.filters.status !== 'all' && c.status !== state.filters.status) return false;
      if (state.filters.type !== 'all' && c.type !== state.filters.type) return false;
      if (state.filters.source !== 'all' && c.source !== state.filters.source) return false;
      if (state.filters.scope === 'global' && c.scope !== 'global') return false;
      if (state.filters.scope === 'project' && (c.scope !== 'project' || (curPk && c.project_key !== curPk))) return false;
      return true;
    });

    const showingSearch = Array.isArray(state.searchResults);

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
        '<select id="fType"><option value="all">全部分类</option><option value="user">user</option><option value="feedback">feedback</option><option value="project">project</option><option value="dead_end">dead_end</option><option value="reference">reference</option></select>' +
        '<select id="fSource"><option value="all">全部来源</option><option value="explicit">显式写入</option><option value="manual_ui">手动编辑</option><option value="auto">自动提炼</option></select>' +
      '</div>' +
      '<div id="cardListArea"></div>';

    bindBannerActions(root);
    root.querySelector('#fScope').value = state.filters.scope;
    root.querySelector('#fStatus').value = state.filters.status;
    root.querySelector('#fType').value = state.filters.type;
    root.querySelector('#fSource').value = state.filters.source;

    ['fScope', 'fStatus', 'fType', 'fSource'].forEach(id => {
      root.querySelector('#' + id).onchange = e => {
        const map = { fScope: 'scope', fStatus: 'status', fType: 'type', fSource: 'source' };
        state.filters[map[id]] = e.target.value;
        state.searchResults = null;
        renderMain();
      };
    });

    const doSearch = async () => {
      const q = root.querySelector('#libSearchInput').value.trim();
      state.searchQuery = q;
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
    if (clr) clr.onclick = () => { state.searchQuery = ''; state.searchResults = null; renderMain(); };
    root.querySelector('#newCardBtn').onclick = () => openEditModal(null);

    const listEl = root.querySelector('#cardListArea');
    if (showingSearch) {
      if (state.searchResults.length === 0) {
        listEl.innerHTML = '<div class="empty">未命中超过静默门槛的记忆 (零噪音放行).</div>';
      } else {
        listEl.innerHTML = state.searchResults.map(r => renderCardItem(r.card, { score: r.score, channel: r.channel })).join('');
      }
    } else if (cards.length === 0) {
      listEl.innerHTML = '<div class="empty">当前筛选条件下暂无记忆卡片.</div>';
    } else {
      listEl.innerHTML = cards.map(c => renderCardItem(c)).join('');
    }
    bindCardActions(listEl);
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
            return '<div class="card"><div class="card-title">' + esc(item.title || item.card_id) + '</div><div class="muted mono">' + esc(item.channel) + ' | ' + esc(item.injected_at) + '</div></div>';
          }).join(''));
    bindBannerActions(root);
    bindCardActions(root);
  }

  function renderPendingView(root) {
    const snap = state.snapshot || {};
    const pending = (snap.cards || []).filter(c => c.status === 'pending_review');
    root.innerHTML =
      renderConfigErrorBanner() +
      (pending.length === 0
        ? '<div class="empty">暂无待确认或冲突记忆. (可在顶部切换 2A 全自动 / 2B 先审后入模式)</div>'
        : pending.map(c => renderCardItem(c)).join(''));
    bindBannerActions(root);
    bindCardActions(root);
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
          : runs.map(r => '<div style="padding:8px 0;border-bottom:1px solid var(--fm-border);"><div class="mono">' + esc(r.started_at) + ' | ' + esc(r.status) + '</div><div class="muted" style="font-size:11.5px;">' + esc(r.summary_json) + '</div></div>').join('')) +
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
        '<div class="grid-2" style="margin-top:8px;">' +
          '<div class="form-row"><label>自动提炼入库模式</label>' +
            '<select id="sWriteMode" style="width:100%;"><option value="2a">2A - 全自动生效 (冲突进待确认)</option><option value="2b">2B - 全部先入待确认栏</option></select>' +
          '</div>' +
          '<div class="form-row"><label>后台提炼后端</label>' +
            '<select id="sLlmProvider" style="width:100%;"><option value="agy">Antigravity 额度 (默认)</option><option value="openai">自定义 OpenAI 兼容 API</option><option value="off">关闭后台自动提炼</option></select>' +
          '</div>' +
        '</div>' +
        '<div class="grid-2">' +
          '<div class="form-row"><label>Antigravity 提炼模型</label>' +
            '<select id="sExtractModel" style="width:100%;">' +
              '<option value="gemini-helium-low">Gemini Helium (Low) - 推荐</option>' +
              '<option value="gemini-helium-medium">Gemini Helium (Medium)</option>' +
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
        '<div class="form-row"><label>隐私排除项目 (每行一个项目路径或 project_key, 名单内不跑后台提炼)</label>' +
          '<textarea id="sExcluded" rows="3">' + esc((cfg.privacy?.excludedProjects || []).join('\n')) + '</textarea>' +
        '</div>' +
        '<div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;margin-top:8px;">' +
          '<span class="muted mono">数据目录: ' + esc(snap.dataDir || '') + '</span>' +
          '<button class="btn primary" id="saveSettingsBtn">保存设置</button>' +
        '</div>' +
      '</div>';

    bindBannerActions(root);
    root.querySelector('#sWriteMode').value = cfg.writeMode || '2a';
    root.querySelector('#sLlmProvider').value = llm.provider || 'agy';
    root.querySelector('#sExtractModel').value = agy.extractModel || 'gemini-helium-low';
    root.querySelector('#sDreamModel').value = agy.dreamModel || 'gemini-helium-medium';

    root.querySelector('#saveSettingsBtn').onclick = async () => {
      try {
        const excluded = root.querySelector('#sExcluded').value
          .split(/\r?\n/).map(s => s.trim()).filter(Boolean);
        await apiPost('/api/settings/save', {
          enabled: root.querySelector('#sEnabled').checked,
          writeMode: root.querySelector('#sWriteMode').value,
          dreaming: {
            enabled: root.querySelector('#sDreamEnabled').checked,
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
    modal.classList.add('open');
  }

  function closeEditModal() {
    document.getElementById('editModal').classList.remove('open');
    state.editingCard = null;
  }

  document.getElementById('closeModalBtn').onclick = closeEditModal;
  document.getElementById('cancelEditBtn').onclick = closeEditModal;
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
  document.getElementById('modePill').onclick = async () => {
    if (state.snapshot?.config?._configError) {
      state.tab = 'settings';
      renderTabs();
      renderMain();
      showToast('配置异常熔断中, 请在设置页核对后保存恢复');
      return;
    }
    const cur = state.snapshot?.config?.writeMode || '2a';
    const next = cur === '2a' ? '2b' : '2a';
    try {
      await apiPost('/api/settings/save', { writeMode: next });
      showToast(next === '2a' ? '已切换为 2A 全自动生效模式' : '已切换为 2B 先审后入模式');
      await loadSnapshot();
    } catch (err) {
      showToast('切换失败: ' + err.message);
    }
  };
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
