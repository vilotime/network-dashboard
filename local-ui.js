'use strict';
// ---------------------------------------------------------------------------
// 本地 RSS 版新增的两个页面（数据源 / 本地设置）。
// 原版 renderer 负责看板、事件追踪、自定义事件；这里不碰它的核心流程，
// 只调用它已经暴露在 window 上的函数。
// ---------------------------------------------------------------------------
(function () {
  const byId = (id) => document.getElementById(id);

  function whenReady(fn) {
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', fn);
    else fn();
  }

  function make(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  // 成功/失败等提示统一走原版的 applymsg 结果弹窗（notice-mask + notice-modal）。
  function showHintPopup(text) {
    const message = String(text || '').trim();
    if (!message) return;
    if (typeof window.openApplyResultModal === 'function') {
      window.openApplyResultModal('提示', message);
      return;
    }
    const mask = byId('applymsg-mask');
    const modal = byId('applymsg-modal');
    const title = byId('applymsg-title');
    const body = byId('applymsg-body');
    if (!mask || !modal) return;
    if (title) title.textContent = '提示';
    if (body) body.textContent = message;
    mask.hidden = false;
    modal.hidden = false;
    void modal.offsetWidth;
    mask.classList.add('open');
    modal.classList.add('open');
  }

  function setMessage(node, text, kind) {
    if (!node) return;
    node.textContent = '';
    node.classList.remove('ok', 'err');
    if (!text) return;
    if (kind === 'ok' || kind === 'err') {
      // 不再在表单/卡片里显示绿色或红色小字，改为原版弹窗。
      showHintPopup(text);
      return;
    }
    node.textContent = text;
    if (kind) node.classList.add(kind);
  }

  function errText(err) {
    const raw = String((err && err.message) || err || '未知错误');
    return raw.replace(/^Error invoking remote method '[^']*':\s*(?:Error:\s*)?/, '');
  }

  const SERVER_SYNC_DAY_OPTIONS = [3, 7, 14, 30];
  let serverSyncModalActive = false;
  let serverSyncCloseTimer = 0;
  let serverSyncMode = 'closed';
  let serverSyncSelectedDays = 30;
  let serverSyncRunning = false;

  function normalizedSyncDays(value) {
    const days = Number(value);
    return SERVER_SYNC_DAY_OPTIONS.includes(days) ? days : 30;
  }

  function updateServerSyncSelectionUI() {
    const buttons = document.querySelectorAll('#server-sync-scope-options .sync-scope-btn');
    buttons.forEach((button) => {
      button.classList.toggle('is-active', Number(button.dataset.days) === serverSyncSelectedDays);
    });
    const note = byId('server-sync-scope-note');
    if (!note) return;
    const retentionHours = Number(serverState && serverState.status && serverState.status.retentionHours) || 0;
    const retention = retentionHours > 0 ? retentionLabel(retentionHours) : '';
    const parts = [];
    if (retention) parts.push(`${retention}；`);
    parts.push('只补所选范围内缺失的数据，已拉取的区间不会重复下载，本地已有数据也不会删除。');
    if (retentionHours > 0 && serverSyncSelectedDays * 24 > retentionHours) {
      parts.push('选择范围超过服务器保留窗口时，最多只能拉取服务端现有的数据。');
    }
    note.textContent = parts.join('');
  }

  function setServerSyncDialogMode(mode) {
    serverSyncMode = mode;
    const scope = byId('server-sync-scope');
    const progress = byId('server-sync-progress-panel');
    const start = byId('server-sync-start');
    const cancel = byId('server-sync-cancel');
    if (scope) scope.hidden = mode !== 'select';
    if (progress) progress.hidden = mode !== 'progress';
    if (start) {
      start.hidden = mode !== 'select';
      start.disabled = false;
    }
    if (cancel) {
      cancel.disabled = false;
      cancel.textContent = '取消';
    }
  }

  function openServerSyncModal(selectedDays) {
    const mask = byId('server-sync-mask');
    const modal = byId('server-sync-modal');
    if (!mask || !modal) return;
    if (serverSyncCloseTimer) {
      window.clearTimeout(serverSyncCloseTimer);
      serverSyncCloseTimer = 0;
    }
    serverSyncModalActive = true;
    serverSyncSelectedDays = normalizedSyncDays(selectedDays);
    const label = byId('server-sync-label');
    const fill = byId('server-sync-fill');
    const percent = byId('server-sync-percent');
    if (label) label.textContent = '正在准备拉取…';
    if (fill) fill.style.width = '0%';
    if (percent) percent.textContent = '0%';
    setServerSyncDialogMode('select');
    updateServerSyncSelectionUI();
    mask.hidden = false;
    modal.hidden = false;
    void modal.offsetWidth;
    mask.classList.add('open');
    modal.classList.add('open');
  }

  function closeServerSyncModal() {
    if (!serverSyncModalActive) return;
    serverSyncModalActive = false;
    serverSyncMode = 'closed';
    const mask = byId('server-sync-mask');
    const modal = byId('server-sync-modal');
    if (!mask || !modal) return;
    mask.classList.remove('open');
    modal.classList.remove('open');
    serverSyncCloseTimer = window.setTimeout(() => {
      mask.hidden = true;
      modal.hidden = true;
      serverSyncCloseTimer = 0;
    }, 200);
  }

  function updateServerSyncProgress(payload) {
    if (!serverSyncModalActive || serverSyncMode !== 'progress') return;
    const data = payload || {};
    const label = byId('server-sync-label');
    const fill = byId('server-sync-fill');
    const percent = byId('server-sync-percent');
    const cancel = byId('server-sync-cancel');
    const value = Math.max(0, Math.min(100, Number(data.percent) || 0));
    if (label && data.label) label.textContent = String(data.label);
    if (fill) fill.style.width = `${value}%`;
    if (percent) percent.textContent = `${Math.round(value)}%`;
    if (data.canceling || data.canceled) {
      if (cancel) {
        cancel.disabled = true;
        cancel.textContent = data.canceled ? '已取消' : '正在取消…';
      }
    }
  }

  async function beginServerSync() {
    if (serverSyncRunning || serverSyncMode !== 'select') return;
    const apiRef = api();
    if (!apiRef || !apiRef.server || typeof apiRef.server.sync !== 'function') return;
    serverSyncRunning = true;
    setServerSyncDialogMode('progress');
    const label = byId('server-sync-label');
    const fill = byId('server-sync-fill');
    const percent = byId('server-sync-percent');
    if (label) label.textContent = '正在准备拉取…';
    if (fill) fill.style.width = '0%';
    if (percent) percent.textContent = '0%';
    const serverSync = byId('src-server-sync');
    const oldText = serverSync ? serverSync.textContent : '';
    if (serverSync) {
      serverSync.disabled = true;
      serverSync.textContent = '刷新中…';
    }
    try {
      const data = await apiRef.server.sync({ days: serverSyncSelectedDays });
      if (data) {
        renderRemoteSources(data);
        setServerStatus(data);
      }
    } catch (err) {
      showHintPopup(`刷新失败：${errText(err)}`);
    } finally {
      serverSyncRunning = false;
      closeServerSyncModal();
      if (serverSync) {
        serverSync.disabled = false;
        serverSync.textContent = oldText;
      }
    }
  }

  function bindServerSyncModal() {
    const cancel = byId('server-sync-cancel');
    if (cancel) {
      cancel.addEventListener('click', async () => {
        if (serverSyncMode === 'select') {
          closeServerSyncModal();
          return;
        }
        if (serverSyncMode !== 'progress') return;
        const apiRef = api();
        if (!apiRef || !apiRef.server || typeof apiRef.server.cancelSync !== 'function') return;
        cancel.disabled = true;
        cancel.textContent = '正在取消…';
        const label = byId('server-sync-label');
        if (label) label.textContent = '正在取消…';
        try {
          const result = await apiRef.server.cancelSync();
          if (result && result.ok === false && label) label.textContent = '同步已完成';
        } catch (err) {
          if (label) label.textContent = '取消失败';
          showHintPopup(`取消失败：${errText(err)}`);
        }
      });
    }
    const start = byId('server-sync-start');
    if (start) start.addEventListener('click', () => { beginServerSync(); });
    document.querySelectorAll('#server-sync-scope-options .sync-scope-btn').forEach((button) => {
      button.addEventListener('click', () => {
        serverSyncSelectedDays = normalizedSyncDays(button.dataset.days);
        updateServerSyncSelectionUI();
      });
    });
    const apiRef = api();
    if (apiRef && apiRef.server && typeof apiRef.server.onSyncProgress === 'function') {
      apiRef.server.onSyncProgress((payload) => updateServerSyncProgress(payload));
    }
  }

  function fmtTime(value) {
    if (!value) return '—';
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return String(value);
    const pad = (n) => String(n).padStart(2, '0');
    return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
  }

  function retentionLabel(hours) {
    const value = Number(hours);
    if (!Number.isFinite(value) || value <= 0) return '';
    if (value >= 24 && value % 24 === 0) return `服务器保留 ${value / 24} 天`;
    return `服务器保留 ${value} 小时`;
  }

  function api() {
    return window.netana && window.netana.local ? window.netana.local : null;
  }

  // -------------------------------------------------------------------------
  // 数据源页
  // -------------------------------------------------------------------------
  const sourceState = { list: [], editingId: '' };
  let pendingSourceDelete = null;
  let dataMode = 'local';
  let serverState = null;

  function sourceStatusTag(source) {
    let cls = 'off';
    let label = '待拉取';
    if (source.enabled === false) {
      label = '已停用';
    } else if (source.lastStatus === 'ok') {
      cls = 'ok';
      label = '正常';
    } else if (source.lastStatus === 'error') {
      cls = 'err';
      label = '拉取失败';
    }
    return make('span', `src-tag ${cls}`, label);
  }

  function resetSourceForm() {
    sourceState.editingId = '';
    const name = byId('src-name');
    const url = byId('src-url');
    const interval = byId('src-interval');
    const enabled = byId('src-enabled');
    const save = byId('src-save');
    const title = byId('source-drawer-title');
    const mode = byId('src-form-mode');
    if (name) name.value = '';
    if (url) url.value = '';
    if (interval) interval.value = '30';
    if (enabled) enabled.checked = true;
    if (save) save.textContent = '添加数据源';
    if (title) title.textContent = '添加数据源';
    if (mode) mode.textContent = 'RSS / Atom';
  }

  function fillSourceForm(source) {
    sourceState.editingId = source.id;
    const name = byId('src-name');
    const url = byId('src-url');
    const interval = byId('src-interval');
    const enabled = byId('src-enabled');
    const save = byId('src-save');
    const title = byId('source-drawer-title');
    const mode = byId('src-form-mode');
    if (name) name.value = source.name || '';
    if (url) url.value = source.url || '';
    if (interval) interval.value = String(source.intervalMinutes || 30);
    if (enabled) enabled.checked = source.enabled !== false;
    if (save) save.textContent = '保存修改';
    if (title) title.textContent = '编辑数据源';
    if (mode) mode.textContent = 'RSS / Atom';
  }

  function openSourceDrawer(source) {
    if (dataMode === 'server') return;
    if (source) fillSourceForm(source);
    else resetSourceForm();
    const mask = byId('source-mask');
    const drawer = byId('source-drawer');
    if (!mask || !drawer) return;
    mask.hidden = false;
    drawer.setAttribute('aria-hidden', 'false');
    mask.classList.remove('open');
    drawer.classList.remove('open');
    void drawer.offsetWidth;
    mask.classList.add('open');
    drawer.classList.add('open');
    const name = byId('src-name');
    if (name) {
      try { name.focus(); } catch (_err) { /* ignore */ }
    }
  }

  function closeSourceDrawer(reset) {
    const mask = byId('source-mask');
    const drawer = byId('source-drawer');
    if (!mask || !drawer) return;
    mask.classList.remove('open');
    drawer.classList.remove('open');
    drawer.setAttribute('aria-hidden', 'true');
    window.setTimeout(() => {
      if (!drawer.classList.contains('open')) mask.hidden = true;
    }, 300);
    if (reset !== false) resetSourceForm();
  }

  function openSourceDeleteConfirm(source) {
    if (!source) return;
    pendingSourceDelete = source;
    const mask = byId('src-delete-mask');
    const modal = byId('src-delete-modal');
    const body = byId('src-delete-body');
    const ok = byId('src-delete-ok');
    const cancel = byId('src-delete-cancel');
    if (body) {
      body.textContent = `确定要删除数据源「${source.name || '未命名数据源'}」吗？`;
    }
    if (ok) ok.disabled = false;
    if (cancel) cancel.disabled = false;
    if (!mask || !modal) return;
    mask.hidden = false;
    modal.hidden = false;
    mask.classList.remove('open');
    modal.classList.remove('open');
    void modal.offsetWidth;
    mask.classList.add('open');
    modal.classList.add('open');
    if (ok) {
      try { ok.focus(); } catch (_err) { /* ignore */ }
    }
  }

  function closeSourceDeleteConfirm() {
    pendingSourceDelete = null;
    const mask = byId('src-delete-mask');
    const modal = byId('src-delete-modal');
    if (!mask || !modal) return;
    mask.classList.remove('open');
    modal.classList.remove('open');
    window.setTimeout(() => {
      if (!modal.classList.contains('open')) {
        mask.hidden = true;
        modal.hidden = true;
      }
    }, 200);
    const ok = byId('src-delete-ok');
    const cancel = byId('src-delete-cancel');
    if (ok) ok.disabled = false;
    if (cancel) cancel.disabled = false;
  }

  async function performSourceDelete() {
    const source = pendingSourceDelete;
    const apiRef = api();
    if (!source || !apiRef) return;
    const ok = byId('src-delete-ok');
    const cancel = byId('src-delete-cancel');
    if (ok) ok.disabled = true;
    if (cancel) cancel.disabled = true;
    const msg = byId('src-form-msg');
    try {
      await apiRef.sources.remove(source.id);
      if (sourceState.editingId === source.id) resetSourceForm();
      closeSourceDeleteConfirm();
      await loadSources();
      window.setTimeout(() => {
        setMessage(byId('src-form-msg'), `已删除数据源「${source.name}」`, 'ok');
      }, 220);
    } catch (err) {
      setMessage(msg, `删除失败：${errText(err)}`, 'err');
      if (ok) ok.disabled = false;
      if (cancel) cancel.disabled = false;
    }
  }

  async function loadSources() {
    const apiRef = api();
    const box = byId('src-list');
    if (!box || !apiRef) return;
    try {
      const data = await apiRef.sources.list();
      sourceState.list = Array.isArray(data && data.sources) ? data.sources : [];
      renderSources();
    } catch (err) {
      box.textContent = '';
      box.appendChild(make('div', 'empty', `读取数据源失败：${errText(err)}`));
    }
  }

  function renderSources() {
    const box = byId('src-list');
    const count = byId('src-count');
    if (!box) return;
    const list = sourceState.list;
    if (count) {
      const enabled = list.filter((s) => s.enabled !== false).length;
      count.textContent = list.length
        ? `${list.length} 个数据源 · ${enabled} 个启用`
        : '';
    }
    box.textContent = '';
    if (!list.length) {
      box.appendChild(make('div', 'empty', '还没有数据源。点击「添加数据源」开始使用。'));
      return;
    }
    list.forEach((source) => box.appendChild(sourceRow(source)));
  }

  function sourceRow(source) {
    const apiRef = api();
    const row = make('div', 'src-row');
    const main = make('div', 'src-main');
    const nameLine = make('div', 'src-name');
    nameLine.appendChild(make('span', '', source.name || '未命名数据源'));
    nameLine.appendChild(sourceStatusTag(source));
    main.appendChild(nameLine);
    main.appendChild(make('div', 'src-url', source.url || ''));

    const metaParts = [`刷新间隔 ${Number(source.intervalMinutes) || 30} 分钟`];
    if (source.lastFetchAt) metaParts.push(`上次拉取 ${fmtTime(source.lastFetchAt)}`);
    if (source.lastCount) metaParts.push(`读取 ${source.lastCount} 条`);
    main.appendChild(make('div', 'src-meta', metaParts.join(' · ')));
    if (source.lastError) {
      main.appendChild(make('div', 'src-meta', `错误：${source.lastError}`));
    }
    row.appendChild(main);

    const actions = make('div', 'src-actions');
    const msg = byId('src-form-msg');

    const fetchBtn = make('button', 'btn', '立即拉取');
    fetchBtn.type = 'button';
    fetchBtn.addEventListener('click', async () => {
      if (!apiRef) return;
      fetchBtn.disabled = true;
      fetchBtn.textContent = '拉取中…';
      try {
        const result = await apiRef.sources.fetchNow(source.id);
        if (result && result.ok) {
          setMessage(msg, `「${source.name}」拉取成功：${result.count} 条`, 'ok');
        } else {
          setMessage(msg, `「${source.name}」拉取失败：${(result && result.error) || '未知错误'}`, 'err');
        }
      } catch (err) {
        setMessage(msg, `拉取失败：${errText(err)}`, 'err');
      } finally {
        await loadSources();
      }
    });
    actions.appendChild(fetchBtn);

    const editBtn = make('button', 'btn', '编辑');
    editBtn.type = 'button';
    editBtn.addEventListener('click', () => openSourceDrawer(source));
    actions.appendChild(editBtn);

    const toggleBtn = make('button', 'btn', source.enabled === false ? '启用' : '停用');
    toggleBtn.type = 'button';
    toggleBtn.addEventListener('click', async () => {
      if (!apiRef) return;
      toggleBtn.disabled = true;
      try {
        await apiRef.sources.save({ id: source.id, enabled: source.enabled === false });
        setMessage(msg, `「${source.name}」已${source.enabled === false ? '启用' : '停用'}`, 'ok');
        await loadSources();
      } catch (err) {
        setMessage(msg, `操作失败：${errText(err)}`, 'err');
        toggleBtn.disabled = false;
      }
    });
    actions.appendChild(toggleBtn);

    const deleteBtn = make('button', 'btn', '删除');
    deleteBtn.type = 'button';
    deleteBtn.addEventListener('click', () => openSourceDeleteConfirm(source));
    actions.appendChild(deleteBtn);

    row.appendChild(actions);
    return row;
  }

  async function saveSourceForm() {
    const apiRef = api();
    if (!apiRef) return;
    const nameEl = byId('src-name');
    const urlEl = byId('src-url');
    const intervalEl = byId('src-interval');
    const enabledEl = byId('src-enabled');
    const saveBtn = byId('src-save');
    const msg = byId('src-form-msg');
    const payload = {
      name: String((nameEl && nameEl.value) || '').trim(),
      url: String((urlEl && urlEl.value) || '').trim(),
      intervalMinutes: Number((intervalEl && intervalEl.value) || 30),
      enabled: !!(enabledEl && enabledEl.checked),
    };
    if (!payload.name) {
      setMessage(msg, '请填写数据源名称', 'err');
      return;
    }
    if (!payload.url) {
      setMessage(msg, '请填写 RSS / Atom 地址', 'err');
      return;
    }
    if (sourceState.editingId) payload.id = sourceState.editingId;
    const oldText = saveBtn ? saveBtn.textContent : '';
    if (saveBtn) {
      saveBtn.disabled = true;
      saveBtn.textContent = '保存中…';
    }
    let ok = false;
    try {
      const result = await apiRef.sources.save(payload);
      const saved = result && result.source;
      await loadSources();
      closeSourceDrawer();
      ok = true;
      setMessage(msg, `已保存数据源「${(saved && saved.name) || payload.name}」`, 'ok');
      if (saved && saved.enabled !== false) {
        apiRef.sources.fetchNow(saved.id).then((fetchResult) => {
          if (fetchResult && !fetchResult.ok) {
            setMessage(msg, `「${saved.name}」首次拉取失败：${fetchResult.error || '未知错误'}`, 'err');
          }
          loadSources();
        }).catch(() => {});
      }
    } catch (err) {
      setMessage(msg, `保存失败：${errText(err)}`, 'err');
    } finally {
      if (saveBtn) {
        saveBtn.disabled = false;
        if (!ok) saveBtn.textContent = oldText;
      }
    }
  }

  async function testSourceForm() {
    const apiRef = api();
    const urlEl = byId('src-url');
    const testBtn = byId('src-test');
    const msg = byId('src-form-msg');
    const url = String((urlEl && urlEl.value) || '').trim();
    if (!url) {
      setMessage(msg, '请先填写 RSS / Atom 地址', 'err');
      return;
    }
    const oldText = testBtn ? testBtn.textContent : '';
    if (testBtn) {
      testBtn.disabled = true;
      testBtn.textContent = '测试中…';
    }
    try {
      const result = await apiRef.sources.test({ url });
      setMessage(msg, `地址可用：${result.title || 'RSS / Atom'}，共 ${result.count} 条`, 'ok');
    } catch (err) {
      setMessage(msg, `测试失败：${errText(err)}`, 'err');
    } finally {
      if (testBtn) {
        testBtn.disabled = false;
        testBtn.textContent = oldText;
      }
    }
  }

  function bindSourcePage() {
    const saveBtn = byId('src-save');
    const cancelBtn = byId('src-cancel');
    const testBtn = byId('src-test');
    const addBtn = byId('src-add-open');
    const mask = byId('source-mask');
    const deleteMask = byId('src-delete-mask');
    const deleteCancel = byId('src-delete-cancel');
    const deleteOk = byId('src-delete-ok');
    const refreshAll = byId('src-refresh-all');
    if (saveBtn) saveBtn.addEventListener('click', saveSourceForm);
    if (cancelBtn) cancelBtn.addEventListener('click', () => closeSourceDrawer());
    if (addBtn) addBtn.addEventListener('click', () => openSourceDrawer(null));
    if (mask) mask.addEventListener('click', () => closeSourceDrawer());
    if (deleteMask) deleteMask.addEventListener('click', closeSourceDeleteConfirm);
    if (deleteCancel) deleteCancel.addEventListener('click', closeSourceDeleteConfirm);
    if (deleteOk) deleteOk.addEventListener('click', performSourceDelete);
    if (testBtn) testBtn.addEventListener('click', testSourceForm);
    document.addEventListener('keydown', (event) => {
      if (event.key !== 'Escape') return;
      const deleteModal = byId('src-delete-modal');
      if (deleteModal && deleteModal.classList.contains('open')) {
        closeSourceDeleteConfirm();
        return;
      }
      const drawer = byId('source-drawer');
      if (drawer && drawer.classList.contains('open')) closeSourceDrawer();
    });
    ['src-name', 'src-url', 'src-interval'].forEach((id) => {
      const input = byId(id);
      if (!input) return;
      input.addEventListener('keydown', (event) => {
        if (event.key === 'Enter') {
          event.preventDefault();
          saveSourceForm();
        }
      });
    });
    if (refreshAll) {
      refreshAll.addEventListener('click', async () => {
        const apiRef = api();
        if (!apiRef) return;
        const oldText = refreshAll.textContent;
        refreshAll.disabled = true;
        refreshAll.textContent = '拉取中…';
        try {
          const result = await apiRef.refreshAll();
          setMessage(
            byId('src-form-msg'),
            `已拉取 ${result.okCount}/${result.sourceCount} 个数据源${result.failCount ? `，${result.failCount} 个失败` : ''}`,
            result.failCount ? 'err' : 'ok'
          );
        } catch (err) {
          setMessage(byId('src-form-msg'), `全部拉取失败：${errText(err)}`, 'err');
        } finally {
          refreshAll.disabled = false;
          refreshAll.textContent = oldText;
          await loadSources();
        }
      });
    }
    const serverRefresh = byId('src-server-refresh');
    if (serverRefresh) {
      serverRefresh.addEventListener('click', async () => {
        const apiRef = api();
        if (!apiRef || !apiRef.server || !apiRef.server.refresh) return;
        const oldText = serverRefresh.textContent;
        serverRefresh.disabled = true;
        serverRefresh.textContent = '连接中…';
        try {
          const data = await apiRef.server.refresh();
          if (data) {
            renderRemoteSources(data);
            setServerStatus(data);
          }
        } catch (err) {
          showHintPopup(`连接失败：${errText(err)}`);
        } finally {
          serverRefresh.disabled = false;
          serverRefresh.textContent = oldText;
        }
      });
    }
    const serverSync = byId('src-server-sync');
    if (serverSync) {
      serverSync.addEventListener('click', async () => {
        const apiRef = api();
        if (!apiRef || !apiRef.server || !apiRef.server.sync) return;
        if (serverSyncRunning || serverSyncMode !== 'closed') return;
        let days = serverState && serverState.syncDays;
        if (!SERVER_SYNC_DAY_OPTIONS.includes(Number(days))) {
          try {
            const data = await apiRef.server.get();
            if (data) {
              serverState = data;
              days = data.syncDays;
            }
          } catch (_err) { /* 使用默认区间 */ }
        }
        openServerSyncModal(days);
      });
    }
    window.__loadSourcesPage = loadSourcesPage;
    resetSourceForm();
  }

  // -------------------------------------------------------------------------
  // 数据模式与服务器数据源
  // -------------------------------------------------------------------------
  let modeBusy = false;

  function applyModeUI() {
    const srcSelect = byId('src-mode-select');
    const locSelect = byId('loc-mode-select');
    if (srcSelect && srcSelect.value !== dataMode) srcSelect.value = dataMode;
    if (locSelect && locSelect.value !== dataMode) locSelect.value = dataMode;
    if (typeof window.refreshDropdown === 'function') {
      window.refreshDropdown('src-mode-select');
      window.refreshDropdown('loc-mode-select');
    }
    const serverMode = dataMode === 'server';
    const localCard = byId('src-local-list-card');
    if (localCard) localCard.hidden = serverMode;
    if (serverMode) closeSourceDrawer();
    const serverCard = byId('src-server-card');
    if (serverCard) serverCard.hidden = !serverMode;
  }

  async function loadMode() {
    const apiRef = api();
    if (!apiRef || !apiRef.mode) return;
    try {
      const data = await apiRef.mode.get();
      dataMode = data && data.mode === 'server' ? 'server' : 'local';
    } catch (_err) {
      dataMode = 'local';
    }
    applyModeUI();
  }

  async function refreshSourcesSurface() {
    applyModeUI();
    if (dataMode === 'server') await loadServerSources();
    else await loadSources();
  }

  async function loadSourcesPage() {
    await loadMode();
    await refreshSourcesSurface();
  }

  async function changeDataMode(nextMode) {
    if (!nextMode || nextMode === dataMode || modeBusy) return;
    const apiRef = api();
    if (!apiRef || !apiRef.mode) return;
    modeBusy = true;
    try {
      await apiRef.mode.set(nextMode);
      dataMode = nextMode;
      applyModeUI();
      await refreshSourcesSurface();
      await refreshServerView(false);
    } catch (err) {
      showHintPopup(errText(err));
      applyModeUI();
    } finally {
      modeBusy = false;
    }
  }

  function bindModeSwitches() {
    ['src-mode-select', 'loc-mode-select', 'loc-server-conn'].forEach((id) => {
      if (typeof window.initDropdown === 'function') window.initDropdown(id);
    });
    ['src-mode-select', 'loc-mode-select'].forEach((id) => {
      const select = byId(id);
      if (!select || select.dataset.modeBound) return;
      select.dataset.modeBound = '1';
      select.addEventListener('change', () => changeDataMode(select.value));
    });
  }

  function remoteSourceStatusTag(source) {
    let label = '待同步';
    let cls = 'off';
    const status = source.lastStatus || source.serverStatus;
    if (source.enabled === false) {
      label = '已停用';
    } else if (status === 'ok') {
      label = '正常';
      cls = 'ok';
    } else if (status === 'error') {
      label = '拉取失败';
      cls = 'err';
    }
    return make('span', `src-tag ${cls}`, label);
  }

  function remoteSourceRow(source) {
    const row = make('div', 'src-row');
    const main = make('div', 'src-main');
    const nameLine = make('div', 'src-name');
    nameLine.appendChild(make('span', '', source.name || '未命名来源'));
    nameLine.appendChild(remoteSourceStatusTag(source));
    main.appendChild(nameLine);

    const bits = [`刷新间隔 ${Number(source.intervalMinutes) || 30} 分钟`];
    if (source.lastFetchAt) bits.push(`上次拉取 ${fmtTime(source.lastFetchAt)}`);
    else if (source.serverLastSnapshotAt) bits.push(`服务器快照 ${fmtTime(source.serverLastSnapshotAt)}`);
    if (source.lastCount) bits.push(`${source.lastCount} 条`);
    main.appendChild(make('div', 'src-meta', bits.join(' · ')));

    const error = source.lastError || source.serverLastError;
    if (error) main.appendChild(make('div', 'src-meta', `错误：${error}`));
    if (source.historyGap) {
      main.appendChild(make('div', 'src-meta', '快照历史不完整：超出服务端保留范围或同步曾中断'));
    }
    row.appendChild(main);
    return row;
  }

  function serverSourceStatusText(data) {
    const status = (data && data.status) || {};
    const phase = status.phase || 'idle';
    if (phase === 'connecting') return '正在连接…';
    if (phase === 'error') return '连接失败';
    if (phase === 'ready') {
      const name = status.serverName ? ` · ${status.serverName}` : '';
      const count = Array.isArray(data.sources) ? data.sources.length : 0;
      const retention = retentionLabel(status.retentionHours);
      return `已连接${name}${retention ? ` · ${retention}` : ''} · ${count} 个来源`;
    }
    return data && data.configReady ? '等待连接' : '未配置';
  }

  function renderRemoteSources(data) {
    const box = byId('src-server-list');
    if (!box) return;
    const label = byId('src-server-status');
    if (label) {
      label.textContent = serverSourceStatusText(data);
      label.title = (data && data.status && data.status.error) || '';
    }
    box.textContent = '';
    const list = data && Array.isArray(data.sources) ? data.sources : [];
    if (!list.length) {
      const empty = make(
        'div',
        'empty',
        (data && data.status && data.status.phase === 'error')
          ? `连接失败：${(data.status && data.status.error) || '未知错误'}`
          : '还没有服务器数据源。请先在「设置」里配置并连接自建服务器。'
      );
      box.appendChild(empty);
      return;
    }
    list.forEach((source) => box.appendChild(remoteSourceRow(source)));
  }

  async function loadServerSources() {
    const data = await refreshServerView(false);
    renderRemoteSources(data);
  }

  // -------------------------------------------------------------------------
  // 本地设置页（服务器配置 + 大模型 + 本地数据）
  // -------------------------------------------------------------------------
  function toggleServerConnectionRows() {
    const conn = byId('loc-server-conn');
    if (!conn) return;
    const mode = conn.value === 'frp' ? 'frp' : 'direct';
    document.querySelectorAll('#local-settings [data-server-conn]').forEach((row) => {
      row.hidden = row.dataset.serverConn !== mode;
    });
  }

  function setServerFields(data) {
    const conn = byId('loc-server-conn');
    const url = byId('loc-server-url');
    const token = byId('loc-server-token');
    const frpServer = byId('loc-frp-server');
    const frpToken = byId('loc-frp-token');
    const frpSecret = byId('loc-frp-secret');
    const frpService = byId('loc-frp-service');
    const frpCa = byId('loc-frp-ca');
    const frpPath = byId('loc-frp-path');
    if (conn) conn.value = data && data.connectionMode === 'frp' ? 'frp' : 'direct';
    if (url) url.value = (data && data.baseUrl) || '';
    if (token) {
      token.value = '';
      token.placeholder = data && data.tokenSet ? '已保存（留空保持不变）' : '未设置（可留空）';
    }
    if (frpServer) frpServer.value = (data && data.frpServer) || '';
    if (frpToken) {
      frpToken.value = '';
      frpToken.placeholder = data && data.frpTokenSet ? '已保存（留空保持不变）' : '未设置（可留空）';
    }
    if (frpSecret) {
      frpSecret.value = '';
      frpSecret.placeholder = data && data.frpSecretSet ? '已保存（留空保持不变）' : '未设置';
    }
    if (frpService) frpService.value = (data && data.frpService) || '';
    if (frpCa) frpCa.value = (data && data.frpCaFile) || '';
    if (frpPath) frpPath.value = (data && data.frpPath) || '';
    if (typeof window.refreshDropdown === 'function') {
      window.refreshDropdown('loc-server-conn');
    }
    toggleServerConnectionRows();
  }

  function collectServerPayload() {
    return {
      connectionMode: (byId('loc-server-conn') || {}).value === 'frp' ? 'frp' : 'direct',
      baseUrl: String((byId('loc-server-url') || {}).value || '').trim(),
      token: String((byId('loc-server-token') || {}).value || '').trim(),
      frpServer: String((byId('loc-frp-server') || {}).value || '').trim(),
      frpToken: String((byId('loc-frp-token') || {}).value || '').trim(),
      frpSecret: String((byId('loc-frp-secret') || {}).value || '').trim(),
      frpService: String((byId('loc-frp-service') || {}).value || '').trim(),
      frpCaFile: String((byId('loc-frp-ca') || {}).value || '').trim(),
      frpPath: String((byId('loc-frp-path') || {}).value || '').trim(),
    };
  }

  function setServerStatus(data) {
    const status = byId('loc-server-status');
    if (!status) return;
    serverState = data || null;
    const mode = data && data.mode;
    const provider = (data && data.status) || {};
    let text = '本地模式';
    let error = '';
    if (mode === 'server') {
      if (provider.phase === 'connecting') {
        text = '正在连接…';
      } else if (provider.phase === 'error') {
        text = '连接失败';
        error = String(provider.error || '');
      } else if (provider.phase === 'ready') {
        const name = provider.serverName ? ` · ${provider.serverName}` : '';
        const protocol = provider.protocol ? ` · 协议 v${provider.protocol}` : '';
        const retention = retentionLabel(provider.retentionHours);
        text = `已连接${name}${protocol}${retention ? ` · ${retention}` : ''}`;
      } else {
        text = data.configReady ? '等待连接' : '未配置';
      }
    }
    status.textContent = text;
    status.title = error;
  }

  async function refreshServerView(fillFields) {
    const apiRef = api();
    if (!apiRef) return null;
    try {
      const data = await apiRef.server.get();
      if (fillFields) setServerFields(data);
      setServerStatus(data);
      return data;
    } catch (err) {
      if (fillFields) showHintPopup(`读取服务器设置失败：${errText(err)}`);
      return null;
    }
  }

  async function loadLocalInfo() {
    const apiRef = api();
    if (!apiRef) return;
    try {
      const info = await apiRef.info();
      const dir = byId('loc-data-dir');
      const version = byId('loc-version');
      if (dir) {
        dir.textContent = (info && info.dataDir) || '—';
        dir.title = (info && info.dataDir) || '';
      }
      if (version) version.textContent = (info && info.version) || '—';
    } catch (_err) {
      // 读取失败不影响设置页其他内容
    }
  }

  function setSettingsBusy(busy) {
    ['loc-server-save', 'loc-server-test', 'loc-llm-save', 'loc-llm-test'].forEach((id) => {
      const button = byId(id);
      if (button) button.disabled = !!busy;
    });
  }

  function setLlmFields(data) {
    const keyEl = byId('loc-llm-key');
    const baseEl = byId('loc-llm-base-url');
    const modelEl = byId('loc-llm-model');
    if (baseEl) baseEl.value = (data && data.baseUrl) || '';
    if (modelEl) modelEl.value = (data && data.model) || '';
    if (keyEl) {
      keyEl.value = '';
      keyEl.placeholder = data && data.apiKeySet ? '已保存（留空保持不变）' : '未设置';
    }
  }

  async function refreshLlmView(fillFields) {
    const apiRef = api();
    if (!apiRef || !apiRef.llm) return;
    try {
      const data = await apiRef.llm.get();
      if (fillFields) setLlmFields(data);
    } catch (err) {
      setMessage(byId('loc-llm-msg'), `读取大模型设置失败：${errText(err)}`, 'err');
    }
  }

  async function saveLlmSettings() {
    const apiRef = api();
    if (!apiRef || !apiRef.llm) return;
    const keyEl = byId('loc-llm-key');
    const baseEl = byId('loc-llm-base-url');
    const modelEl = byId('loc-llm-model');
    const msg = byId('loc-llm-msg');
    const payload = {
      apiKey: String((keyEl && keyEl.value) || '').trim(),
      baseUrl: String((baseEl && baseEl.value) || '').trim(),
      model: String((modelEl && modelEl.value) || '').trim(),
    };
    setMessage(msg, '', '');
    setSettingsBusy(true);
    try {
      const result = await apiRef.llm.set(payload);
      setLlmFields(result);
      setMessage(msg, '大模型设置已保存', 'ok');
    } catch (err) {
      setMessage(msg, `保存失败：${errText(err)}`, 'err');
    } finally {
      setSettingsBusy(false);
    }
  }

  async function testLlmSettings() {
    const apiRef = api();
    if (!apiRef || !apiRef.llm) return;
    const keyEl = byId('loc-llm-key');
    const baseEl = byId('loc-llm-base-url');
    const modelEl = byId('loc-llm-model');
    const msg = byId('loc-llm-msg');
    setMessage(msg, '', '');
    setSettingsBusy(true);
    try {
      const result = await apiRef.llm.test({
        apiKey: String((keyEl && keyEl.value) || '').trim(),
        baseUrl: String((baseEl && baseEl.value) || '').trim(),
        model: String((modelEl && modelEl.value) || '').trim(),
      });
      setMessage(msg, `连接成功${result && result.reply ? `：${result.reply}` : ''}`, 'ok');
    } catch (err) {
      setMessage(msg, `连接失败：${errText(err)}`, 'err');
    } finally {
      setSettingsBusy(false);
    }
  }

  async function saveServerSettings() {
    const apiRef = api();
    if (!apiRef) return;
    const payload = collectServerPayload();
    setSettingsBusy(true);
    try {
      const result = await apiRef.server.set(payload);
      if (result) {
        setServerFields(result);
        setServerStatus(result);
      }
      showHintPopup(result && result.status && result.status.phase === 'error'
        ? `服务器设置已保存，但连接失败：${result.status.error || '未知错误'}`
        : '服务器设置已保存');
      if (dataMode === 'server') await refreshSourcesSurface();
    } catch (err) {
      showHintPopup(`保存失败：${errText(err)}`);
    } finally {
      setSettingsBusy(false);
    }
  }

  async function testServerSettings() {
    const apiRef = api();
    if (!apiRef) return;
    const payload = collectServerPayload();
    setSettingsBusy(true);
    try {
      const result = await apiRef.server.test(payload);
      const name = (result && result.serverName) || '服务器';
      const count = result && Number.isFinite(Number(result.sourceCount))
        ? Number(result.sourceCount)
        : 0;
      showHintPopup(`连接成功：${name}，共 ${count} 个数据源`);
    } catch (err) {
      showHintPopup(`连接失败：${errText(err)}`);
    } finally {
      setSettingsBusy(false);
    }
  }

  function bindSettingsPage() {
    const saveBtn = byId('loc-server-save');
    const testBtn = byId('loc-server-test');
    const conn = byId('loc-server-conn');
    const openBtn = byId('loc-open-data');
    const llmSave = byId('loc-llm-save');
    const llmTest = byId('loc-llm-test');
    if (saveBtn) saveBtn.addEventListener('click', saveServerSettings);
    if (testBtn) testBtn.addEventListener('click', testServerSettings);
    if (conn) conn.addEventListener('change', toggleServerConnectionRows);
    const caBrowse = byId('loc-frp-ca-browse');
    if (caBrowse) {
      caBrowse.addEventListener('click', async () => {
        const apiRef = api();
        if (!apiRef || !apiRef.server || typeof apiRef.server.pickFrpCa !== 'function') return;
        caBrowse.disabled = true;
        try {
          const result = await apiRef.server.pickFrpCa();
          if (result && result.canceled) return;
          const input = byId('loc-frp-ca');
          if (input && result && result.path) input.value = result.path;
        } catch (err) {
          showHintPopup(`选择证书文件失败：${errText(err)}`);
        } finally {
          caBrowse.disabled = false;
        }
      });
    }
    const frpcBrowse = byId('loc-frp-path-browse');
    if (frpcBrowse) {
      frpcBrowse.addEventListener('click', async () => {
        const apiRef = api();
        if (!apiRef || !apiRef.server || typeof apiRef.server.pickFrpPath !== 'function') return;
        frpcBrowse.disabled = true;
        try {
          const result = await apiRef.server.pickFrpPath();
          if (result && result.canceled) return;
          const input = byId('loc-frp-path');
          if (input && result && result.path) input.value = result.path;
        } catch (err) {
          showHintPopup(`选择 frpc 程序失败：${errText(err)}`);
        } finally {
          frpcBrowse.disabled = false;
        }
      });
    }
    if (llmSave) llmSave.addEventListener('click', saveLlmSettings);
    if (llmTest) llmTest.addEventListener('click', testLlmSettings);
    if (openBtn) {
      openBtn.addEventListener('click', async () => {
        const apiRef = api();
        if (!apiRef) return;
        try {
          await apiRef.openDataFolder();
        } catch (err) {
          showHintPopup(`打开目录失败：${errText(err)}`);
        }
      });
    }
    loadLocalInfo();
    refreshServerView(true);
    refreshLlmView(true);
  }

  // -------------------------------------------------------------------------
  // 数据更新：只刷新当前模式对应的数据源视图
  // -------------------------------------------------------------------------
  function bindUpdates() {
    const apiRef = api();
    if (!apiRef || typeof apiRef.onUpdated !== 'function') return;
    apiRef.onUpdated(() => {
      if (dataMode === 'server') {
        refreshServerView(false).then((data) => {
          if (data) renderRemoteSources(data);
        });
      } else {
        loadSources();
        refreshServerView(false);
      }
    });
  }

  whenReady(() => {
    bindSourcePage();
    bindServerSyncModal();
    bindSettingsPage();
    bindUpdates();
    bindModeSwitches();
    loadMode().then(() => refreshSourcesSurface()).catch(() => {});
  });
})();
