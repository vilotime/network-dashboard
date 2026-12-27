'use strict';

// network-ana-desktop —— 原生渲染进程（排版对齐 origin 的 Streamlit 看板）
// 左侧控制台侧栏 + 指标行 + 2×2 方形卡片 + 词云 / 数据源概览。
// 数据来自主进程转发的 JSON API（/api/dashboard 等），离线时用 cache.json 快照。

const $ = (sel) => document.querySelector(sel);

// 服务端给的链接一律先过协议白名单：只放 http/https。
// 这些标题都是可点的 <a>，如果数据里塞了 javascript: / data: 进来，点一下就能在
// 渲染进程里执行脚本（能读明文 Key、能切 SSH、能关水印）。
function safeHref(url) {
  const raw = String(url || '').trim();
  return /^https?:\/\//i.test(raw) ? raw : '';
}

// 「要不要重画」用的轻量签名：以前每次推送都对着整份数组做 JSON.stringify，
// 数据一多就卡住渲染线程。现在只拼长度 / 首尾标识 / 批次时间这类便宜的值。
function sig(...parts) {
  return parts.map((v) => (v === null || v === undefined ? '' : String(v))).join('|');
}

// ---------------------------------------------------------------------------
// 状态
// ---------------------------------------------------------------------------
let dashboard = null;
let source = '';                      // '' = 全部（跨平台）
let scope = '最近 24 小时';          // 词频统计范围
let topN = 10;
let currentPage = 'dashboard';
// 设备授权状态由服务端决定（见下面「访问状态」一节）：accessState / deviceAdmin 都在那里初始化
let deviceAdmin = false;
let charts = {};
let chartAnimationsPaused = false;
// 折线图/事件热度用 SVG 渲染。原版 canvas 在高速滚动时容易出现 GPU 纹理残留，
// 这些图点数很少，SVG 的 DOM 合成不会留下旧帧，外观和动画保持原样。
const SVG_LINE_CHART_IDS = new Set([
  'chart-new',
  'chart-heat',
  'chart-event-heat',
  'chart-custom-heat',
]);
let lastCloudWords = [];              // 最近一次渲染的词云数据（窗口 resize 时按新尺寸重排）
let events = [];
let eventsTotal = 0;                  // 服务端统计的事件总数（列表可能只回前 400 条）
let eventsQuery = '';                 // 事件列表搜索关键词
let eventsRevealAll = false;          // 定位到某事件时临时展示全部（绕开「列表条数」截断）
const EVENT_ROW_HEIGHT = 59;
const EVENT_ROW_BUFFER = 6;
const eventVirtual = {
  shown: [],
  indexByKey: new Map(),
  offsetTop: 0,
  vlist: null,
  win: null,
  start: -1,
  end: -1,
  raf: 0,
};
let currentEventKey = '';
let eventDetailRequestSeq = 0;         // 事件切换的代次：慢请求回来时不能覆盖后点的事件
let pendingFocus = '';               // 从看板「追踪」跳过来时待定位的 source::url
let pendingFocusTitle = '';          // 对应热点标题（URL 对不上时用标题兜底匹配）
let currentCustomId = '';            // 自定义事件页当前选中项
let currentEvent = null;             // 事件追踪页当前事件详情
let similarCandidates = [];          // 查相似事件结果
let manualEvents = [];               // 查相似弹窗里「手动选择其他事件」候选池（时间窗内全部事件）
let manualSelected = [];             // 手动选择的其他事件（已加入待合并列表）
let mergedNodes = [];                // 合并后的时间线节点（带 deleted 标记，删除的不参与生成）
let mergeAction = null;              // 当前合并动作：{type:'create'}|{type:'append'|'custom-append', targetId, title}
let renderDataMode = 'local';        // 切换事件时的补间动画修复只应用于本地模式，服务器模式保持原版

// ---------------------------------------------------------------------------
// 通用工具
// ---------------------------------------------------------------------------
function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}

// ---------------------------------------------------------------------------
// 自绘悬浮提示：替代浏览器原生 title（原生提示框是系统方角样式、很丑）。
// 首次悬停时把元素上的 title 收进 data-tip（避免系统提示再弹），统一用自绘提示显示。
// ---------------------------------------------------------------------------
const TOOLTIP_DELAY = 260;            // 悬停多久后弹出（毫秒）
let tooltipTimer = 0;
let tooltipTarget = null;
let tooltipObserver = null;
let tooltipObserving = false;
let tooltipMuted = null;             // 刚被点击过的元素：移开再回来才重新提示

function tooltipOwner(node) {
  const element = node && node.closest ? node.closest('[data-tip], [title]') : null;
  if (!element) return null;
  const text = element.dataset.tip || element.getAttribute('title');
  return text ? element : null;
}

function hideTooltip() {
  clearTimeout(tooltipTimer);
  tooltipTarget = null;
  if (tooltipObserver && tooltipObserving) {
    tooltipObserver.disconnect();
    tooltipObserving = false;
  }
  const tip = $('#tooltip');
  if (tip) tip.classList.remove('show');
}

function initTooltips() {
  const tip = document.createElement('div');
  tip.id = 'tooltip';
  document.body.appendChild(tip);

  // 定位：默认显示在元素下方居中，空间不够翻到上方；水平方向夹在窗口内，
  // 小箭头（CSS ::before）始终指向元素中心。
  const positionTip = (target) => {
    const rect = target.getBoundingClientRect();
    const tw = tip.offsetWidth;
    const th = tip.offsetHeight;
    // 名称列的时长气泡：在名字下方留出间距（下移），不再贴着字
    const nameTip = !!(target.dataset && target.dataset.tipAlign === 'left');
    // 活跃日历格：提示放在格子上方、不带小尾巴（和 GitHub 一致）
    const anchoredAbove = !!(target.dataset && target.dataset.tipAbove === '1');
    let y = nameTip ? rect.bottom + 10 : rect.bottom + 8;
    let below = true;
    if (anchoredAbove) {
      y = rect.top - th - 6;
      below = false;
    } else if (y + th > window.innerHeight - 8) {
      y = rect.top - th - 8;
      below = false;
    }
    if (y < 8) y = Math.max(8, rect.bottom + 8);
    // 带 data-tip-align="left" 的气泡整体左移、贴向列左边；箭头仍指在元素中心
    const alignLeft = target.dataset && target.dataset.tipAlign === 'left';
    const x = alignLeft
      ? Math.max(8, Math.min(rect.left - 30, window.innerWidth - tw - 8))
      : Math.max(8, Math.min(rect.left + rect.width / 2 - tw / 2, window.innerWidth - tw - 8));
    tip.style.left = `${Math.round(x)}px`;
    tip.style.top = `${Math.round(y)}px`;
    tip.classList.toggle('below', below);
    tip.classList.toggle('above', !below);
    const caret = Math.max(10, Math.min(rect.left + rect.width / 2 - x, tw - 10));
    tip.style.setProperty('--caret-x', `${Math.round(caret)}px`);
  };

  const show = (target) => {
    const text = target.dataset.tip || target.getAttribute('title');
    if (!text) return;
    // 带 data-tip-overflow 的元素只在文字真的被省略号截断时才提示（完整标题不做冗余提示）
    if (target.dataset.tipOverflow && target.scrollWidth <= target.clientWidth + 1) return;
    if (target.getAttribute('title')) {
      target.dataset.tip = text;
      target.removeAttribute('title');   // 兜底：阻止系统原生提示再弹
    }
    // 文字包一层 span：行高收紧一点，配合 flex 让文字在气泡里上下真正居中
    tip.innerHTML = '';
    const span = document.createElement('span');
    span.textContent = text;
    tip.appendChild(span);
    tip.classList.toggle('no-caret', !!(target.dataset && target.dataset.tipNoCaret === '1'));
    // 日历格的小提示再紧凑一点（上下更短）
    tip.classList.toggle('compact', !!(target.dataset && target.dataset.tipAbove === '1'));
    positionTip(target);
    tip.classList.add('show');
    // 列表/卡片重渲染后锚点可能被移除：一旦发现锚点脱离文档就收起，避免提示悬空残留
    if (tooltipObserver && !tooltipObserving) {
      tooltipObserver.observe(document.body, { childList: true, subtree: true });
      tooltipObserving = true;
    }
  };

  tooltipObserver = new MutationObserver(() => {
    if (tooltipTarget && !tooltipTarget.isConnected) hideTooltip();
  });

  document.addEventListener('mouseover', (event) => {
    const target = tooltipOwner(event.target);
    if (!target) { hideTooltip(); return; }
    if (target === tooltipTarget) return;
    if (target === tooltipMuted) return;   // 刚点过这个元素：先把鼠标移开再回来
    tooltipMuted = null;
    clearTimeout(tooltipTimer);
    tooltipTarget = target;
    tooltipTimer = setTimeout(() => {
      if (tooltipTarget === target && target.isConnected) show(target);
    }, TOOLTIP_DELAY);
  });

  document.addEventListener('mouseout', (event) => {
    const target = tooltipOwner(event.target);
    if (!target) return;
    if (event.relatedTarget && target.contains(event.relatedTarget)) return;
    if (target === tooltipMuted) tooltipMuted = null;
    hideTooltip();
  });

  // 点击、滚动、按 Esc、窗口失焦都收起，避免提示遮挡内容
  document.addEventListener('mousedown', () => {
    tooltipMuted = tooltipTarget;
    hideTooltip();
  }, true);
  document.addEventListener('keydown', (event) => { if (event.key === 'Escape') hideTooltip(); });
  window.addEventListener('scroll', hideTooltip, true);
  window.addEventListener('blur', hideTooltip);
  // 自定义下拉框弹出时也收起提示
  document.addEventListener('dd:open', hideTooltip);
}

// ---------------------------------------------------------------------------
// 自绘下拉框：原生 <select> 的弹出菜单是系统方角样式、无法定制，
// 这里用「隐藏的 select（只保留状态与 change 事件）+ 圆角深色自绘菜单」替代
// ---------------------------------------------------------------------------
const dropdowns = {};

function initDropdown(selectId) {
  const select = document.getElementById(selectId);
  if (!select || select.dataset.ddReady) return;
  select.dataset.ddReady = '1';

  const wrap = el('div', 'dd');
  const trigger = el('button', 'dd-trigger');
  trigger.type = 'button';
  trigger.setAttribute('aria-haspopup', 'listbox');
  trigger.setAttribute('aria-expanded', 'false');
  const label = el('span', 'dd-label');
  const caret = el('span', 'dd-caret');
  caret.innerHTML = '<svg viewBox="0 0 10 6" width="10" height="6" aria-hidden="true">'
    + '<path d="M1 1l4 4 4-4" fill="none" stroke="currentColor" stroke-width="1.6" '
    + 'stroke-linecap="round" stroke-linejoin="round"/></svg>';
  trigger.append(label, caret);

  const menu = el('div', 'dd-menu');
  wrap.append(trigger);
  // 抽屉 / 弹窗自带 transform + overflow: hidden，会裁掉绝对定位的菜单：
  // 这类容器里的下拉把菜单挂到 body 上（positionMenu 会按视口 fixed 定位）
  const floating = !!select.closest('.drawer, .notice-modal');
  if (floating) {
    menu.classList.add('dd-float');
    document.body.appendChild(menu);
  } else {
    wrap.appendChild(menu);
  }

  // 把原生 select 挪进 wrap 并隐藏：它继续作为数据源，程序改 value 依然生效
  select.parentNode.insertBefore(wrap, select);
  wrap.appendChild(select);
  select.style.display = 'none';

  const api = {
    refresh() {
      const opt = select.options[select.selectedIndex];
      label.textContent = opt ? opt.textContent : '';
      menu.innerHTML = '';
      Array.from(select.options).forEach((optNode) => {
        const item = el('div', 'dd-item' + (optNode.value === select.value ? ' active' : ''), optNode.textContent);
        item.addEventListener('click', () => {
          const changed = select.value !== optNode.value;
          select.value = optNode.value;
          api.refresh();
          close();
          if (changed) select.dispatchEvent(new Event('change', { bubbles: true }));
        });
        menu.appendChild(item);
      });
    },
  };

  function open() {
    // 打开前先收起其它已展开的下拉，避免两个菜单同时显示
    closeOtherMenus(menu);
    api.refresh();
    menu.classList.add('open');
    positionMenu(menu, trigger);
    trigger.setAttribute('aria-expanded', 'true');
    document.dispatchEvent(new CustomEvent('dd:open'));
  }
  function close() {
    menu.classList.remove('open');
    trigger.setAttribute('aria-expanded', 'false');
  }
  trigger.addEventListener('click', (event) => {
    event.stopPropagation();
    if (menu.classList.contains('open')) close();
    else open();
  });
  document.addEventListener('click', (event) => {
    // 抽屉里的下拉菜单挂在 body 上，点菜单内部不算「点外面」
    if (wrap.contains(event.target) || menu.contains(event.target)) return;
    close();
  });
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') close();
  });

  dropdowns[selectId] = api;
  api.refresh();
}

function refreshDropdown(selectId) {
  const api = dropdowns[selectId];
  if (api) api.refresh();
}

// 收起除指定菜单外的所有下拉/选择器菜单
function closeOtherMenus(keep) {
  document.querySelectorAll('.dd-menu.open').forEach((otherMenu) => {
    if (otherMenu !== keep) otherMenu.classList.remove('open');
  });
  document.querySelectorAll('.dd-trigger[aria-expanded="true"]').forEach((btn) => {
    btn.setAttribute('aria-expanded', 'false');
  });
  document.querySelectorAll('.dd-value.open').forEach((input) => input.classList.remove('open'));
}

function closeAllMenus() {
  document.querySelectorAll('.dd-menu.open').forEach((menu) => menu.classList.remove('open'));
  document.querySelectorAll('.dd-trigger[aria-expanded="true"]').forEach((btn) => {
    btn.setAttribute('aria-expanded', 'false');
  });
  document.querySelectorAll('.dd-value.open').forEach((input) => input.classList.remove('open'));
}

// 菜单改为 fixed 定位并动态计算坐标：不会被卡片的 overflow 容器裁掉，
// 超出视口右侧左移、底部不够时向上翻转
const menuAnchors = new WeakMap();

function positionMenu(menu, anchor, fixedWidth) {
  const rect = anchor.getBoundingClientRect();
  menu.style.position = 'fixed';
  menu.style.right = 'auto';
  menu.style.width = fixedWidth ? `${fixedWidth}px` : `${Math.round(rect.width)}px`;
  menu.style.left = `${Math.round(rect.left)}px`;
  menu.style.top = `${Math.round(rect.bottom + 4)}px`;
  // 先按展开位置测量实际宽高，再做边界修正
  const mw = menu.offsetWidth;
  const mh = menu.offsetHeight;
  const maxLeft = window.innerWidth - mw - 8;
  const maxTop = window.innerHeight - mh - 8;
  const left = Math.min(Math.max(8, rect.left), Math.max(8, maxLeft));
  let top = rect.bottom + 4;
  if (top > maxTop) top = Math.max(8, rect.top - mh - 4);
  menu.style.left = `${Math.round(left)}px`;
  menu.style.top = `${Math.round(top)}px`;
  menuAnchors.set(menu, { anchor, fixedWidth });
}

// 页面滚动时让已展开的菜单跟随锚点重新定位（锚点滚出视口才收起），
// 而不是直接关闭，避免用户滚动列表时菜单意外消失
function repositionMenus() {
  const menus = document.querySelectorAll('.dd-menu.open');
  if (!menus.length) return;
  menus.forEach((menu) => {
    const info = menuAnchors.get(menu);
    if (!info) return;
    const rect = info.anchor.getBoundingClientRect();
    const visible = rect.bottom > 0 && rect.top < window.innerHeight
      && rect.right > 0 && rect.left < window.innerWidth;
    if (!visible) {
      menu.classList.remove('open');
      return;
    }
    positionMenu(menu, info.anchor, info.fixedWidth);
  });
}

// ---------------------------------------------------------------------------
// 自绘日期选择器（替代原生 input[type=date] 的系统方角日历）
// ---------------------------------------------------------------------------
function initDatePicker() {
  const input = $('#custom-node-date');
  const menu = $('#custom-node-date-menu');
  if (!input || !menu || input.dataset.pickerReady) return;
  input.dataset.pickerReady = '1';
  const wrap = input.parentElement;
  let view = new Date();
  const pad2 = (n) => String(n).padStart(2, '0');
  const fmt = (d) => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;

  function render() {
    const year = view.getFullYear();
    const month = view.getMonth();
    const first = new Date(year, month, 1);
    const lead = (first.getDay() + 6) % 7;              // 周一开头
    const daysInMonth = new Date(year, month + 1, 0).getDate();
    const prevDays = new Date(year, month, 0).getDate();
    const selected = input.value;
    const today = fmt(new Date());
    const total = Math.ceil((lead + daysInMonth) / 7) * 7;
    let cells = '';
    for (let i = 0; i < total; i += 1) {
      const dayNum = i - lead + 1;
      let d;
      let other = false;
      if (dayNum < 1) { d = new Date(year, month - 1, prevDays + dayNum); other = true; }
      else if (dayNum > daysInMonth) { d = new Date(year, month + 1, dayNum - daysInMonth); other = true; }
      else { d = new Date(year, month, dayNum); }
      const value = fmt(d);
      cells += `<div class="dd-cal-day${other ? ' other' : ''}${value === selected ? ' selected' : ''}${value === today ? ' today' : ''}" data-value="${value}">${d.getDate()}</div>`;
    }
    menu.innerHTML = `
      <div class="dd-cal-head">
        <span class="dd-cal-nav" data-nav="-1">‹</span>
        <span class="dd-cal-title">${year} 年 ${month + 1} 月</span>
        <span class="dd-cal-nav" data-nav="1">›</span>
      </div>
      <div class="dd-cal-body">
        <div class="dd-cal-week"><span>一</span><span>二</span><span>三</span><span>四</span><span>五</span><span>六</span><span>日</span></div>
        <div class="dd-cal-grid">${cells}</div>
      </div>
      <div class="dd-cal-foot"><span data-act="today">今天</span><span data-act="clear">清空</span></div>`;
    menu.querySelectorAll('[data-nav]').forEach((btn) => btn.addEventListener('click', (event) => {
      event.stopPropagation();
      view = new Date(year, month + Number(btn.dataset.nav), 1);
      render();
    }));
    menu.querySelectorAll('.dd-cal-day').forEach((cell) => cell.addEventListener('click', () => {
      input.value = cell.dataset.value;
      close();
    }));
    menu.querySelectorAll('[data-act]').forEach((btn) => btn.addEventListener('click', (event) => {
      event.stopPropagation();
      if (btn.dataset.act === 'today') input.value = fmt(new Date());
      if (btn.dataset.act === 'clear') input.value = '';
      close();
    }));
  }

  function open() {
    closeOtherMenus(menu);
    // 打开时定位到已选月份 / 当前月
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(input.value);
    view = match ? new Date(Number(match[1]), Number(match[2]) - 1, 1) : new Date();
    render();
    menu.classList.add('open');
    positionMenu(menu, input, 248);
    input.classList.add('open');
  }
  function close() {
    menu.classList.remove('open');
    input.classList.remove('open');
  }
  input.addEventListener('click', (event) => {
    event.stopPropagation();
    if (menu.classList.contains('open')) close();
    else open();
  });
  document.addEventListener('click', (event) => {
    if (!wrap.contains(event.target)) close();
  });
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') close();
  });
}

// ---------------------------------------------------------------------------
// 自绘时间选择器（替代原生 input[type=time] 的系统弹窗）
// ---------------------------------------------------------------------------
function initTimePicker() {
  const input = $('#custom-node-time');
  const menu = $('#custom-node-time-menu');
  if (!input || !menu || input.dataset.pickerReady) return;
  input.dataset.pickerReady = '1';
  const wrap = input.parentElement;
  let selHour = 0;
  let selMinute = 0;

  function render() {
    let hours = '';
    for (let h = 0; h < 24; h += 1) {
      hours += `<div class="dd-time-item${h === selHour ? ' selected' : ''}" data-h="${h}">${pad2(h)}</div>`;
    }
    let minutes = '';
    for (let m = 0; m < 60; m += 5) {
      minutes += `<div class="dd-time-item${m === selMinute ? ' selected' : ''}" data-m="${m}">${pad2(m)}</div>`;
    }
    menu.innerHTML = `<div class="dd-time-wrap">
        <div class="dd-time-col">${hours}</div>
        <div class="dd-time-col">${minutes}</div>
      </div>`;
    menu.querySelectorAll('[data-h]').forEach((item) => item.addEventListener('click', (event) => {
      event.stopPropagation();
      selHour = Number(item.dataset.h);
      render();                     // 保持展开，继续选分钟
    }));
    menu.querySelectorAll('[data-m]').forEach((item) => item.addEventListener('click', (event) => {
      event.stopPropagation();
      selMinute = Number(item.dataset.m);
      commit();
    }));
  }

  function pad2(n) {
    return String(n).padStart(2, '0');
  }

  function commit() {
    input.value = `${pad2(selHour)}:${pad2(selMinute)}`;
    close();
  }

  function open() {
    closeOtherMenus(menu);
    const match = /^(\d{1,2}):(\d{1,2})$/.exec(input.value);
    if (match) {
      selHour = Math.min(23, Number(match[1]));
      selMinute = Math.min(55, Math.round(Number(match[2]) / 5) * 5);
    }
    render();
    menu.classList.add('open');
    positionMenu(menu, input, 132);
    input.classList.add('open');
  }
  function close() {
    menu.classList.remove('open');
    input.classList.remove('open');
  }
  input.addEventListener('click', (event) => {
    event.stopPropagation();
    if (menu.classList.contains('open')) close();
    else open();
  });
  document.addEventListener('click', (event) => {
    if (!wrap.contains(event.target)) close();
  });
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') close();
  });
}

// 顶栏状态只有三种（圆点颜色跟着走）：绿=实时 / 黄=加载中 / 红=连接失败。
// 具体原因（隧道未就绪、拉取失败…）不进文字，挂到 title 上悬停查看。
const STATUS_LABEL = { live: '实时', connecting: '加载中', error: '连接失败', outdated: '版本过旧', busy: '服务器繁忙' };

// 勿扰状态：只驱动刷新按钮左边的铃铛图标，不改状态文字
let dndActiveState = { active: false, remainMinutes: 0 };

function statusKey(level) {
  return STATUS_LABEL[level] ? level : 'connecting';   // 未知状态一律按"加载中"
}

// 低层渲染：文字由调用方给（瞬时提示用），圆点颜色仍按 level 走
function setStatus(level, detail) {
  const node = $('#status');
  const key = statusKey(level);
  node.className = `status--${key}`;
  node.textContent = detail || STATUS_LABEL[key];
}

// 状态栏分两类：
//   · 「真实状态」——主进程发来的（正在连接 / 实时 / 拉取失败…），只显示三态词之一；
//   · 「瞬时提示」——页面自己的操作反馈，显示 2 秒后**回到上一个真实状态**。
let stableStatus = { level: 'connecting', detail: '正在连接…' };

function applyStatus(level, detail) {
  const key = statusKey(level);
  stableStatus = { level: key, detail: detail || '' };
  const node = $('#status');
  node.className = `status--${key}`;
  node.textContent = STATUS_LABEL[key];          // 只显示 实时 / 加载中 / 连接失败
}

// 瞬时提示：操作反馈只停留 2 秒，随后切回真实的连接状态
let flashTimer = null;

function flashStatus(level, detail, ms = 2000) {
  const key = statusKey(level);
  const node = $('#status');
  node.className = `status--${key}`;
  // 状态区永远只显示 实时 / 加载中 / 连接失败 三个词；操作反馈不写进顶栏文字
  node.textContent = STATUS_LABEL[key];
  if (flashTimer) clearTimeout(flashTimer);
  flashTimer = setTimeout(() => {
    flashTimer = null;
    applyStatus(stableStatus.level, stableStatus.detail);
  }, ms);
}

function fmtTime(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso).slice(5, 16);
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

// ISO 时间串（本地存储里是 2026-11-13T07:26:44.412Z 这种 UTC 形式）
// → 本地时区的「YYYY-MM-DD HH:MM」，界面上不再直接暴露 T / Z / 毫秒
function fmtDateTime(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  const pad = (n) => String(n).padStart(2, '0');
  if (Number.isNaN(d.getTime())) return String(iso).replace('T', ' ').slice(0, 16);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} `
    + `${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function shortTitle(text, limit) {
  const t = String(text || '');
  return t.length > limit ? `${t.slice(0, limit - 1)}…` : t;
}

function getChart(id) {
  if (!window.echarts) return null;
  const node = document.getElementById(id);
  if (!node) return null;
  if (!charts[id]) {
    // 本地新上榜话题数会用 DOM 列表占用同一个容器；切回 ECharts 时先清掉列表节点。
    if (node.firstChild) node.innerHTML = '';
    const renderer = SVG_LINE_CHART_IDS.has(id) ? 'svg' : 'canvas';
    try { charts[id] = window.echarts.init(node, null, { renderer }); } catch (_e) { return null; }
    // 容器尺寸变化（拖动窗口 / 切页后布局变化）时只在布局稳定后的下一帧重排，
    // 避免拖动过程中 canvas 被拉伸错位
    if (typeof ResizeObserver !== 'undefined') {
      try {
        new ResizeObserver(() => resizeCharts()).observe(node);
      } catch (_e) { /* ignore */ }
    }
  }
  return charts[id];
}

// 合并到下一帧统一重排所有图表：拖动窗口时每帧只 resize 一次，画面不会错位/拉伸
let resizeRaf = null;
let windowAnimating = false;      // 窗口正在做最大化/还原的缩放动画

// 滚动时把已经开始的 ECharts 动画暂停，停止后恢复；避免高速滚动期间
// 图表仍逐帧更新，和 GPU 合成抢同一帧（这也是原版残影的来源之一）。
function setChartAnimationsPaused(paused) {
  if (chartAnimationsPaused === paused) return;
  chartAnimationsPaused = paused;
  Object.keys(charts).forEach((id) => {
    const chart = charts[id];
    if (!chart) return;
    try {
      const animation = chart.getZr && chart.getZr().animation;
      if (!animation) return;
      if (paused && typeof animation.pause === 'function') animation.pause();
      else if (!paused && typeof animation.resume === 'function') animation.resume();
    } catch (_err) { /* ignore */ }
  });
}

// 自绘滑块：把「已走过」的部分用强调色填上（CSS 靠 --fill 画渐变）
function syncRangeFill(input) {
  if (!input) return;
  const min = Number(input.min || 0);
  const max = Number(input.max || 100);
  const value = Number(input.value || 0);
  const ratio = max > min ? (value - min) / (max - min) : 1;
  input.style.setProperty('--fill', `${(Math.min(1, Math.max(0, ratio)) * 100).toFixed(2)}%`);
}

function initRanges() {
  document.querySelectorAll('input[type="range"]').forEach((input) => {
    syncRangeFill(input);
    input.addEventListener('input', () => syncRangeFill(input));
  });
}

// macOS 浮层滚动条：滚动时才显示。
// scroll 事件不冒泡，但在捕获阶段会经过 document，所以一个捕获监听就能覆盖所有滚动容器；
// 滚动中给该容器加 .is-scrolling（CSS 据此显示滑块），静止 700ms 后自动摘掉。
// 同时在 body 上标记滚动中：滚动期间关闭吸顶毛玻璃和卡片过渡，并把看板重绘推迟到停止后。
const scrollHideTimers = new WeakMap();
let bodyScrollResetTimer = 0;
let mainScrollNotified = false;

function setMainScrolling(active) {
  if (mainScrollNotified === active) return;
  mainScrollNotified = active;
  try {
    if (window.netana && typeof window.netana.setUiScrolling === 'function') {
      window.netana.setUiScrolling(active);
    }
  } catch (_err) {}
}

function initAutoHideScrollbars() {
  document.addEventListener('scroll', (event) => {
    if (document.body) {
      document.body.classList.add('is-scrolling');
      setMainScrolling(true);
      setChartAnimationsPaused(true);
      if (bodyScrollResetTimer) window.clearTimeout(bodyScrollResetTimer);
      bodyScrollResetTimer = window.setTimeout(() => {
        bodyScrollResetTimer = 0;
        if (document.body) document.body.classList.remove('is-scrolling');
        setMainScrolling(false);
        setChartAnimationsPaused(false);
        flushDeferredDashboardRender();
      }, 180);
    }
    const node = event.target;
    if (!node || !node.classList) return;
    node.classList.add('is-scrolling');
    const prev = scrollHideTimers.get(node);
    if (prev) window.clearTimeout(prev);
    scrollHideTimers.set(node, window.setTimeout(() => {
      node.classList.remove('is-scrolling');
      scrollHideTimers.delete(node);
    }, 700));
  }, { capture: true, passive: true });
}

// 红黄绿灯的符号显隐。
// 不用纯 CSS :hover 的原因：点完按钮后窗口尺寸会变（最大化/还原/最小化），
// 指针没有移动，鼠标事件也不会再派发，:hover 会一直停在"按过的那颗"上，
// 于是鼠标早移开了、符号却留在那里。改成自己记状态：
// 只有在按钮组上真的收到指针事件时才显示，点按钮、失焦、指针移出都立刻收掉。
let glyphsVisible = false;

function setGlyphsVisible(on) {
  const next = !!on;
  const actions = document.querySelector('.traffic-lights');
  if (actions) actions.classList.toggle('glyphs-on', next);
  glyphsVisible = next;
}

function initTitlebarGlyphs() {
  const actions = document.querySelector('.traffic-lights');
  if (!actions) return;

  actions.addEventListener('mouseenter', () => setGlyphsVisible(true));
  actions.addEventListener('mousemove', () => setGlyphsVisible(true));
  actions.addEventListener('mouseleave', () => setGlyphsVisible(false));

  // 指针在按钮组外移动就收掉（窗口尺寸变化后事件可能断档，这里兜底）
  document.addEventListener('mousemove', (event) => {
    if (!glyphsVisible) return;
    if (event.target instanceof Node && actions.contains(event.target)) return;
    setGlyphsVisible(false);
  }, true);

  // 点完按钮立刻收掉：这三颗都会改变窗口状态，指针位置已经不可信了
  actions.querySelectorAll('.win-btn').forEach((button) => {
    button.addEventListener('click', () => setGlyphsVisible(false));
  });

  window.addEventListener('blur', () => setGlyphsVisible(false));
}

// ---------------------------------------------------------------------------
// 窗口拖动：交给系统（-.webkit-app-region: drag 写在 index.html 的 .titlebar / .sticky-header 上）
// ---------------------------------------------------------------------------
// 以前是自绘拖动（pointermove 里算屏幕坐标发给主进程 setPosition），为了躲掉右键弹出的
// Windows 原生窗口菜单。但在高缩放（125%/150%/175%）的机器上，这一套要自己算 DIP，
// 判断"是否最大化"的阈值会失效，一拖就把窗口还原成比屏幕还大的尺寸（界面像被拉长）。
// 现在右键菜单的代价我们接受，拖动交回系统：DPI、贴靠、双击最大化都由 Windows 处理。
// 仍然保留一条兜底：页面里（非输入框处）右键不弹系统菜单。

// 窗口尺寸变化时的重排策略：
// - 图表：每帧都跟着容器走。之前按 20fps 节流，结果容器已经变窄、canvas 还停在旧尺寸，
//   被卡片 overflow:hidden 裁掉一条边，看着就是「边缘在抖」；
// - 词云：绝对定位的像素坐标，重排最费（螺旋装箱），所以等拖动停下来（200ms 静默）再算一次，
//   尺寸没变就跳过；
// - 拖动期间给 body 挂 .resizing：临时关掉吸顶 header 的毛玻璃，避免 blur 每帧重算导致的边缘闪动；
// - 隐藏页（display:none）一律跳过，避免被缩成 0 尺寸。
let cloudResizeTimer = null;
let lastCloudSize = '';
let resizeSettleTimer = null;

function applyChartResize() {
  Object.entries(charts).forEach(([id, instance]) => {
    if (!instance) return;
    const node = document.getElementById(id);
    if (!node || !node.offsetParent) return;
    if (renderDataMode !== 'server') {
      const width = node.clientWidth;
      const height = node.clientHeight;
      if (!width || !height) return;
      // 本地模式：尺寸没变不重复 resize，避免事件详情头部换行时打断切换补间动画。
      if (typeof instance.getWidth === 'function'
          && Math.abs(instance.getWidth() - width) < 0.5
          && Math.abs(instance.getHeight() - height) < 0.5) return;
    }
    try { instance.resize(); } catch (_e) { /* ignore */ }
  });
}

function scheduleCloudRelayout() {
  if (cloudResizeTimer) clearTimeout(cloudResizeTimer);
  cloudResizeTimer = window.setTimeout(() => {
    cloudResizeTimer = null;
    const box = $('#cloud');
    if (!box || !box.offsetParent || !lastCloudWords.length) return;
    const key = `${box.clientWidth}x${box.clientHeight}`;
    if (key === lastCloudSize) return;          // 尺寸没变，不用白算一遍
    lastCloudSize = key;
    layoutWordCloud(box, lastCloudWords);
  }, 200);
}

// 拖动窗口期间用轻量样式（关毛玻璃），停手 200ms 后恢复；
// 恢复时再量一次图表尺寸——滚动条槽位/布局在拖动末尾可能又变了 1~4px，
// 不补这一下 canvas 位图会比容器宽一点，看起来像被轻微拉伸
function markResizing() {
  if (!document.body.classList.contains('resizing')) document.body.classList.add('resizing');
  if (resizeSettleTimer) clearTimeout(resizeSettleTimer);
  resizeSettleTimer = window.setTimeout(() => {
    resizeSettleTimer = null;
    document.body.classList.remove('resizing');
    applyChartResize();
    scheduleCloudRelayout();
  }, 200);
}

function resizeCharts() {
  if (resizeRaf) return;
  resizeRaf = requestAnimationFrame(() => {
    resizeRaf = null;
    applyChartResize();          // 每帧跟上容器尺寸，canvas 不会比卡片宽/窄
    scheduleCloudRelayout();
    markResizing();
  });
}

function clearChartForCustom(id) {
  const instance = charts[id];
  if (instance) {
    try { instance.dispose(); } catch (_e) { /* ignore */ }
    delete charts[id];
  }
  const node = document.getElementById(id);
  if (node) node.innerHTML = '';
  return node;
}

function chartEmpty(id, text) {
  const node = document.getElementById(id);
  if (!node) return;
  // 先销毁旧实例：清空 innerHTML 会移除 echarts 的 canvas，实例若不销毁，
  // 之后有数据时 setOption 会画到已脱离 DOM 的 canvas 上，出现「空白/错位」
  const instance = charts[id];
  if (instance) {
    try { instance.dispose(); } catch (_e) { /* ignore */ }
    delete charts[id];
  }
  node.innerHTML = '';
  const tip = el('div', 'empty', text || '暂无数据');
  tip.style.cssText = 'height:100%;display:flex;align-items:center;justify-content:center;';
  node.appendChild(tip);
  if (!window.echarts) {
    const hint = el('div', 'empty', '请在 network-ana-desktop 目录执行 npm install 后重启');
    hint.style.cssText = 'height:100%;display:flex;align-items:center;justify-content:center;font-size:12px;';
    node.appendChild(hint);
  }
}

// 趋势 / 事件热度折线图：低饱和度的细线 + 很淡的面积，保留连线连续性但不刺眼。
const LINE_BASE = {
  grid: { left: 10, right: 14, top: 12, bottom: 8, containLabel: true },
  tooltip: {
    trigger: 'axis',
    backgroundColor: '#1a1a1d',
    borderColor: '#333338',
    textStyle: { color: '#e8e8ec', fontSize: 12 },
  },
  xAxis: {
    type: 'time',
    axisLabel: { color: '#8a8a90', fontSize: 11 },
    splitLine: { show: false },
    axisLine: { lineStyle: { color: '#333338' } },
  },
  yAxis: {
    type: 'value',
    axisLabel: { color: '#8a8a90', fontSize: 11 },
    splitLine: { lineStyle: { color: 'rgba(255, 255, 255, 0.05)' } },
  },
  series: [{
    id: 'main',
    type: 'line',
    smooth: 0.35,
    showSymbol: false,
    symbol: 'circle',
    symbolSize: 4,
    data: [],
    lineStyle: { color: '#3fc999', width: 1.6, opacity: 0.95 },
    itemStyle: { color: '#3fc999' },
    areaStyle: { color: 'rgba(63, 201, 153, 0.065)' },
    emphasis: { scale: 1.35 },
  }],
};

function hexToRgba(hex, alpha) {
  const raw = String(hex || '').replace('#', '');
  if (!/^[0-9a-f]{6}$/i.test(raw)) return `rgba(255, 255, 255, ${alpha})`;
  const value = parseInt(raw, 16);
  return `rgba(${(value >> 16) & 255}, ${(value >> 8) & 255}, ${value & 255}, ${alpha})`;
}

// 原版的高亮绿/青直接画细线会有些刺眼，换成低饱和度版本；面积只留很淡一层。
const SOFT_LINE_COLORS = {
  '#67e8f9': '#55b4de',
  '#4ade80': '#3fc999',
};
const DEFAULT_LINE_COLOR = '#3fc999';

function lineChart(id, pairs, color, grid, rawPairs, xRange) {
  const chart = getChart(id);
  if (!chart) { chartEmpty(id, 'ECharts 未加载'); return; }
  if (!pairs || !pairs.length) { chart.clear(); chartEmpty(id, '暂无数据'); return; }
  const option = JSON.parse(JSON.stringify(LINE_BASE));
  const lineColor = SOFT_LINE_COLORS[color] || color || DEFAULT_LINE_COLOR;
  option.series[0].lineStyle.color = lineColor;
  option.series[0].itemStyle.color = lineColor;
  option.series[0].areaStyle.color = hexToRgba(lineColor, 0.065);
  if (grid) option.grid = { ...option.grid, ...grid };
  const data = pairs.map(([ts, value]) => [ts, Number(value) || 0]);
  option.series[0].data = data;
  const localMode = renderDataMode !== 'server';
  const scrolling = !!(document.body && document.body.classList.contains('is-scrolling'));
  // 本地和服务器模式都保留补间动画：同一系列合并更新，切换来源时曲线平滑过渡。
  // 滚动期间直接渲染到终态，等停下后再允许下一次动画。
  option.animation = !scrolling;
  option.animationDuration = scrolling ? 0 : 450;
  option.animationDurationUpdate = scrolling ? 0 : 400;
  option.animationEasingUpdate = scrolling ? 'linear' : 'cubicOut';
  if (localMode) {
    // 时间刻度在窄卡片/短时间范围下自动隐藏重叠项，避免 22:0022:0222:04… 挤在一起。
    option.xAxis.axisLabel.hideOverlap = true;
    const node = document.getElementById(id);
    if (node && node.offsetParent && typeof chart.getWidth === 'function') {
      const width = node.clientWidth;
      const height = node.clientHeight;
      if (width > 0 && height > 0
          && (Math.abs(chart.getWidth() - width) > 0.5 || Math.abs(chart.getHeight() - height) > 0.5)) {
        try { chart.resize({ animation: { duration: 0 } }); } catch (_err) {
          try { chart.resize(); } catch (_err2) { /* ignore */ }
        }
      }
    }
  }
  // 移动平均只用于显示，tooltip 仍给原始值；本地和服务器模式都适用。
  const useRaw = !!(rawPairs && rawPairs.length === pairs.length);
  option.tooltip.formatter = (params) => {
    const list = Array.isArray(params) ? params : [params];
    const param = list.find((item) => item && item.seriesIndex === 0) || list[0];
    if (!param) return '';
    const index = param.dataIndex;
    const raw = useRaw ? rawPairs[index] : pairs[index];
    if (!raw) return '';
    const value = Number(raw[1]);
    // 保留原版 tooltip 的系列圆点（绿色/蓝色）；数值列靠右，时间单独一行。
    const marker = param.marker || '';
    const label = useRaw ? '原始值' : '';
    const valueText = Number.isFinite(value) ? Math.round(value) : '';
    // 外层收缩到时间文字宽度，右列和上面的时间右边缘对齐，不再把提示框撑宽
    return '<div style="display:inline-block;text-align:left;">'
      + `<div>${raw[0] || ''}</div>`
      + '<div style="display:flex;align-items:center;justify-content:space-between;gap:20px;margin-top:2px;">'
      + `<span>${marker}${label}</span>`
      + `<span style="text-align:right;">${valueText}</span>`
      + '</div></div>';
  };
  if (xRange && xRange.start && xRange.end) {
    option.xAxis.min = xRange.start;
    option.xAxis.max = xRange.end;
  }
  // 同类型系列合并更新以保留补间动画；从柱子/针点图等多系列状态切回折线时整体重建，
  // 否则 ECharts 会保留旧的 series。
  let notMerge = false;
  try {
    const current = chart.getOption();
    const series = current && current.series;
    const prevType = series && series[0] && series[0].type;
    const prevCount = series ? series.length : 0;
    notMerge = !prevType || prevType !== 'line' || prevCount !== 1;
  } catch (_err) {
    notMerge = false;
  }
  chart.setOption(option, notMerge);
}

// 本地趋势的轻量去抖：3 点居中移动平均，只用于平均热度折线显示，不改变接口原始数据。
function movingAveragePairs(pairs, radius) {
  const span = radius === undefined ? 1 : Math.max(0, Number(radius) || 0);
  if (!Array.isArray(pairs) || pairs.length < 3) return pairs;
  return pairs.map((pair, index) => {
    let sum = 0;
    let count = 0;
    for (let i = index - span; i <= index + span; i++) {
      if (i < 0 || i >= pairs.length) continue;
      sum += Number(pairs[i][1]) || 0;
      count += 1;
    }
    return [pair[0], count ? Math.round(sum / count) : 0];
  });
}

// 本地「新上榜话题数」散点图：横轴时间、纵轴数量；有新增的点亮，空桶保留成小暗点。
function countScatter(id, pairs, range) {
  const chart = getChart(id);
  if (!chart) { chartEmpty(id, 'ECharts 未加载'); return; }
  if (!pairs || !pairs.length) { chart.clear(); chartEmpty(id, '暂无数据'); return; }
  const maxCount = Math.max(0, ...pairs.map(([, value]) => Number(value) || 0));
  const option = {
    backgroundColor: 'transparent',
    grid: { left: 10, right: 16, top: 18, bottom: 8, containLabel: true },
    tooltip: {
      trigger: 'item',
      backgroundColor: '#1a1a1d',
      borderColor: '#333338',
      textStyle: { color: '#e8e8ec', fontSize: 12 },
      formatter: (param) => {
        const value = param && param.value;
        if (!value) return '';
        return `${value[0] || ''}<br/>新上榜话题数：${Number(value[1]) || 0}`;
      },
    },
    xAxis: {
      type: 'time',
      min: range && range.start ? range.start : undefined,
      max: range && range.end ? range.end : undefined,
      axisLabel: { color: '#8a8a90', fontSize: 11, hideOverlap: true },
      splitLine: { show: false },
      axisLine: { lineStyle: { color: '#333338' } },
    },
    yAxis: {
      type: 'value',
      minInterval: 1,
      axisLabel: { color: '#8a8a90', fontSize: 11 },
      splitLine: { lineStyle: { color: 'rgba(255, 255, 255, 0.05)' } },
    },
    series: [{
      id: 'main',
      type: 'scatter',
      data: pairs.map(([ts, value]) => {
        const count = Number(value) || 0;
        return {
          value: [ts, count],
          itemStyle: { color: count > 0 ? '#4ade80' : 'rgba(255, 255, 255, 0.18)' },
        };
      }),
      symbol: 'circle',
      symbolSize: (value) => {
        const count = Number(value && value[1]) || 0;
        return count > 0 ? 5 + Math.min(13, Math.sqrt(count) * 2) : 3;
      },
      label: {
        show: true,
        position: 'top',
        formatter: (param) => {
          const count = Number(param && param.value && param.value[1]) || 0;
          return count > 0 ? String(count) : '';
        },
        color: '#e8e8ec',
        fontSize: 10,
      },
      emphasis: { scale: 1.4 },
      progressive: 0,
    }],
    animationDuration: 450,
    animationDurationUpdate: 400,
    animationEasingUpdate: 'cubicOut',
  };
  if (!maxCount) option.yAxis.max = 1;
  chart.setOption(option, true);
}

// 本地「新上榜话题数」气泡图：横轴时间、纵轴数量，气泡大小也随数量变化。
function countBubble(id, pairs, range) {
  const chart = getChart(id);
  if (!chart) { chartEmpty(id, 'ECharts 未加载'); return; }
  if (!pairs || !pairs.length) { chart.clear(); chartEmpty(id, '暂无数据'); return; }
  const maxCount = Math.max(0, ...pairs.map(([, value]) => Number(value) || 0));
  const option = {
    backgroundColor: 'transparent',
    grid: { left: 10, right: 16, top: 18, bottom: 8, containLabel: true },
    tooltip: {
      trigger: 'item',
      backgroundColor: '#1a1a1d',
      borderColor: '#333338',
      textStyle: { color: '#e8e8ec', fontSize: 12 },
      formatter: (param) => {
        const value = param && param.value;
        if (!value) return '';
        return `${value[0] || ''}<br/>新上榜话题数：${Number(value[1]) || 0}`;
      },
    },
    xAxis: {
      type: 'time',
      min: range && range.start ? range.start : undefined,
      max: range && range.end ? range.end : undefined,
      axisLabel: { color: '#8a8a90', fontSize: 11, hideOverlap: true },
      splitLine: { show: false },
      axisLine: { lineStyle: { color: '#333338' } },
    },
    yAxis: {
      type: 'value',
      minInterval: 1,
      axisLabel: { color: '#8a8a90', fontSize: 11 },
      splitLine: { lineStyle: { color: 'rgba(255, 255, 255, 0.05)' } },
    },
    series: [{
      id: 'main',
      type: 'scatter',
      data: pairs.map(([ts, value]) => {
        const count = Number(value) || 0;
        return {
          value: [ts, count],
          itemStyle: count > 0
            ? { color: 'rgba(74, 222, 128, 0.24)', borderColor: '#4ade80', borderWidth: 1.5 }
            : { color: 'rgba(255, 255, 255, 0.04)', borderColor: 'rgba(255, 255, 255, 0.18)', borderWidth: 1 },
        };
      }),
      symbol: 'circle',
      symbolSize: (value) => {
        const count = Number(value && value[1]) || 0;
        return count > 0 ? 8 + Math.min(28, Math.sqrt(count) * 3) : 4;
      },
      label: {
        show: true,
        position: 'top',
        formatter: (param) => {
          const count = Number(param && param.value && param.value[1]) || 0;
          return count > 0 ? String(count) : '';
        },
        color: '#d7fbe6',
        fontSize: 10,
      },
      emphasis: {
        scale: 1.2,
        itemStyle: { color: 'rgba(74, 222, 128, 0.38)', borderColor: '#86efac' },
      },
      progressive: 0,
    }],
    animationDuration: 450,
    animationDurationUpdate: 400,
    animationEasingUpdate: 'cubicOut',
  };
  if (!maxCount) option.yAxis.max = 1;
  chart.setOption(option, true);
}

// 本地「新上榜话题数」钉棒图（Lollipop）：只画有新增的时段，细竖线 + 圆点。
function countLollipop(id, pairs, range) {
  const chart = getChart(id);
  if (!chart) { chartEmpty(id, 'ECharts 未加载'); return; }
  if (!pairs || !pairs.length) { chart.clear(); chartEmpty(id, '暂无数据'); return; }
  const active = pairs.filter(([, value]) => (Number(value) || 0) > 0);
  if (!active.length) { chart.clear(); chartEmpty(id, '暂无新增话题'); return; }
  const maxCount = Math.max(...active.map(([, value]) => Number(value) || 0));
  const xRange = active.length >= 2
    ? { start: active[0][0], end: active[active.length - 1][0] }
    : range;
  const option = {
    backgroundColor: 'transparent',
    grid: { left: 10, right: 16, top: 18, bottom: 8, containLabel: true },
    tooltip: {
      trigger: 'item',
      backgroundColor: '#1a1a1d',
      borderColor: '#333338',
      textStyle: { color: '#e8e8ec', fontSize: 12 },
      formatter: (param) => {
        const value = param && param.value;
        if (!value) return '';
        return `${value[0] || ''}<br/>新上榜话题数：${Number(value[1]) || 0}`;
      },
    },
    xAxis: {
      type: 'time',
      min: xRange && xRange.start ? xRange.start : undefined,
      max: xRange && xRange.end ? xRange.end : undefined,
      axisLabel: { color: '#8a8a90', fontSize: 11, hideOverlap: true },
      splitLine: { show: false },
      axisLine: { lineStyle: { color: '#333338' } },
    },
    yAxis: {
      type: 'value',
      min: 0,
      minInterval: 1,
      axisLabel: { color: '#8a8a90', fontSize: 11 },
      splitLine: { lineStyle: { color: 'rgba(255, 255, 255, 0.05)' } },
    },
    series: [
      {
        id: 'stem',
        type: 'bar',
        silent: true,
        tooltip: { show: false },
        barWidth: 2,
        data: active,
        itemStyle: { color: 'rgba(74, 222, 128, 0.42)' },
        z: 1,
      },
      {
        id: 'dot',
        type: 'scatter',
        data: active,
        symbol: 'circle',
        symbolSize: 8,
        itemStyle: { color: '#4ade80', borderColor: '#0a0a0b', borderWidth: 1 },
        label: {
          show: true,
          position: 'top',
          formatter: (param) => String(Number(param && param.value && param.value[1]) || 0),
          color: '#d7fbe6',
          fontSize: 10,
        },
        emphasis: { scale: 1.4 },
        z: 2,
      },
    ],
    animationDuration: 450,
    animationDurationUpdate: 400,
    animationEasingUpdate: 'cubicOut',
  };
  if (!maxCount) option.yAxis.max = 1;
  chart.setOption(option, true);
}

// 本地「新上榜话题数」活跃时段列表：只列出有新增的 6 小时时段，最新在前。
function renderActiveSlots(id, pairs, bucketHours, options) {
  const node = clearChartForCustom(id);
  if (!node) return;
  const isHeat = !!(options && options.kind === 'heat');
  const active = (pairs || [])
    .map(([ts, value]) => ({ ts, value: Number(value) || 0 }))
    .filter((row) => row.value > 0)
    .sort((a, b) => String(b.ts).localeCompare(String(a.ts)))
    .slice(0, 10);
  if (!active.length) {
    const tip = el('div', 'empty', isHeat ? '暂无热度数据' : '暂无新增话题');
    tip.style.cssText = 'height:100%;display:flex;align-items:center;justify-content:center;';
    node.appendChild(tip);
    return;
  }
  const step = Number(bucketHours) || 6;
  const list = el('div', isHeat ? 'active-slot-list heat' : 'active-slot-list');
  for (const row of active) {
    const text = String(row.ts || '');
    const date = text.slice(5, 10) || text;
    const hour = Number(text.slice(11, 13));
    const start = Number.isFinite(hour) ? `${String(hour).padStart(2, '0')}:00` : '';
    const end = Number.isFinite(hour) ? `${String(hour + step).padStart(2, '0')}:00` : '';
    const label = start && end ? `${date} ${start}–${end}` : date;
    const item = el('div', 'active-slot');
    item.appendChild(el('span', 'active-slot-dot'));
    item.appendChild(el('span', 'active-slot-time', label));
    item.appendChild(el('span', 'active-slot-count', isHeat ? `${Math.round(row.value)}` : `${row.value} 条`));
    list.appendChild(item);
  }
  node.appendChild(list);
}

// 本地模式：近 7 天环形周视图。日期沿圆周排列，6 小时时段由内圈到外圈。
function renderWeeklyRing(id, pairs, bucketHours, options) {
  const node = clearChartForCustom(id);
  if (!node) return;
  const isHeat = !!(options && options.kind === 'heat');
  const step = Number(bucketHours) || 6;
  const bands = Math.max(1, Math.round(24 / step));
  const parseLocal = (text) => {
    const m = String(text || '').match(
      /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?/
    );
    if (!m) return null;
    const d = new Date(
      Number(m[1]), Number(m[2]) - 1, Number(m[3]),
      Number(m[4]), Number(m[5]), Number(m[6] || 0)
    );
    return Number.isFinite(d.getTime()) ? d : null;
  };
  const dateKey = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  const endParsed = parseLocal(options && options.endTs) || new Date();
  const endDate = new Date(endParsed.getFullYear(), endParsed.getMonth(), endParsed.getDate());
  const days = [];
  for (let offset = 6; offset >= 0; offset -= 1) {
    const d = new Date(endDate);
    d.setDate(endDate.getDate() - offset);
    days.push(d);
  }
  const dayByKey = new Map(days.map((d) => [dateKey(d), d]));
  const cells = new Map(days.map((d) => [dateKey(d), new Map()]));
  let hasValue = false;
  for (const pair of pairs || []) {
    const d = parseLocal(pair[0]);
    if (!d) continue;
    const key = dateKey(d);
    if (!dayByKey.has(key)) continue;
    const slot = Math.floor(d.getHours() / step);
    if (slot < 0 || slot >= bands) continue;
    const value = Number(pair[1]) || 0;
    if (value > 0) hasValue = true;
    cells.get(key).set(slot, value);
  }
  if (!hasValue) {
    const tip = el('div', 'empty', isHeat ? '暂无热度数据' : '暂无新增话题');
    tip.style.cssText = 'height:100%;display:flex;align-items:center;justify-content:center;';
    node.appendChild(tip);
    return;
  }

  const positive = [];
  for (const dayCells of cells.values()) {
    for (const value of dayCells.values()) if (value > 0) positive.push(value);
  }
  const max = Math.max(...positive);
  const min = Math.min(...positive);
  const rgb = isHeat ? '103,232,249' : '74,222,128';
  const weekday = '日一二三四五六';
  const pad = (n) => String(n).padStart(2, '0');
  const slotLabel = (slot) => {
    const start = pad(slot * step);
    const end = pad(slot * step + step);
    return `${start}:00–${end}:00`;
  };

  const wrapper = el('div', 'ring-wrap');
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('class', 'ring-svg');
  svg.setAttribute('viewBox', '0 0 400 340');
  svg.setAttribute('role', 'img');
  svg.setAttribute('aria-label', `${isHeat ? '平均热度' : '新上榜话题数'}环形周视图`);
  wrapper.appendChild(svg);

  const cx = 200;
  const cy = 170;
  const inner = 44;
  const outer = 130;
  const bandWidth = (outer - inner) / bands;
  // 固定周一在上方，一周的 7 个位置保持稳定；区间日期放在中心。
  const weekdayOrder = [1, 2, 3, 4, 5, 6, 0];
  const dayByWeekday = new Map(days.map((d) => [d.getDay(), d]));
  const displayDays = weekdayOrder.map((weekdayIndex) => dayByWeekday.get(weekdayIndex)).filter(Boolean);
  const span = 360 / displayDays.length;
  const gap = 2.2;
  const todayKey = dateKey(endDate);
  const point = (radius, angle) => {
    const rad = angle * Math.PI / 180;
    return { x: cx + radius * Math.sin(rad), y: cy - radius * Math.cos(rad) };
  };
  const sector = (innerRadius, outerRadius, start, end) => {
    const outerStart = point(outerRadius, start);
    const outerEnd = point(outerRadius, end);
    const innerEnd = point(innerRadius, end);
    const innerStart = point(innerRadius, start);
    const large = end - start > 180 ? 1 : 0;
    return `M ${outerStart.x.toFixed(2)} ${outerStart.y.toFixed(2)} `
      + `A ${outerRadius} ${outerRadius} 0 ${large} 1 ${outerEnd.x.toFixed(2)} ${outerEnd.y.toFixed(2)} `
      + `L ${innerEnd.x.toFixed(2)} ${innerEnd.y.toFixed(2)} `
      + `A ${innerRadius} ${innerRadius} 0 ${large} 0 ${innerStart.x.toFixed(2)} ${innerStart.y.toFixed(2)} Z`;
  };

  const tip = el('div', 'ring-tip');
  wrapper.appendChild(tip);
  const positionTip = (event) => {
    const rect = wrapper.getBoundingClientRect();
    let x = event.clientX - rect.left + 12;
    let y = event.clientY - rect.top + 12;
    const width = tip.offsetWidth;
    const height = tip.offsetHeight;
    if (x + width > rect.width - 4) x = event.clientX - rect.left - width - 12;
    if (y + height > rect.height - 4) y = event.clientY - rect.top - height - 12;
    tip.style.left = `${Math.max(4, x)}px`;
    tip.style.top = `${Math.max(4, y)}px`;
  };

  for (let dayIndexValue = 0; dayIndexValue < displayDays.length; dayIndexValue += 1) {
    const day = displayDays[dayIndexValue];
    const centerAngle = dayIndexValue * span;
    const startBase = centerAngle - span / 2 + gap / 2;
    const endBase = centerAngle + span / 2 - gap / 2;
    const dayKey = dateKey(day);
    const dayCells = cells.get(dayKey) || new Map();
    for (let band = 0; band < bands; band += 1) {
      const value = dayCells.get(band) || 0;
      const innerRadius = inner + band * bandWidth;
      const outerRadius = inner + (band + 1) * bandWidth;
      const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
      path.setAttribute('d', sector(innerRadius, outerRadius, startBase, endBase));
      path.setAttribute('class', 'ring-cell');
      if (value > 0) {
        let ratio;
        if (isHeat) ratio = max === min ? 0.82 : (value - min) / (max - min);
        else ratio = value / max;
        ratio = Math.max(0, Math.min(1, ratio));
        path.setAttribute('fill', `rgb(${rgb})`);
        path.setAttribute('fill-opacity', (0.22 + ratio * 0.76).toFixed(3));
      } else {
        path.setAttribute('fill', '#1e1e22');
        path.setAttribute('fill-opacity', '1');
      }
      const dateText = `${day.getFullYear()}-${pad(day.getMonth() + 1)}-${pad(day.getDate())} 周${weekday[day.getDay()]}`;
      const timeText = slotLabel(band);
      const valueText = value > 0
        ? `${isHeat ? '平均热度' : '新上榜话题数'}：${Math.round(value).toLocaleString('zh-CN')}`
        : (isHeat ? '无热度数据' : '新上榜话题数：0');
      const showTip = (event) => {
        tip.textContent = `${dateText}\n${timeText}\n${valueText}`;
        tip.classList.add('show');
        positionTip(event);
      };
      path.addEventListener('pointerenter', showTip);
      path.addEventListener('pointermove', positionTip);
      path.addEventListener('pointerleave', () => tip.classList.remove('show'));
      svg.appendChild(path);
    }

    const labelPoint = point(outer + 22, centerAngle);
    const label = document.createElementNS('http://www.w3.org/2000/svg', 'text');
    label.setAttribute('class', `ring-day-label${dayKey === todayKey ? ' is-today' : ''}`);
    label.setAttribute('x', labelPoint.x.toFixed(2));
    label.setAttribute('y', labelPoint.y.toFixed(2));
    label.textContent = dayKey === todayKey ? '今天' : `周${weekday[day.getDay()]}`;
    svg.appendChild(label);
  }

  const centerTitle = document.createElementNS('http://www.w3.org/2000/svg', 'text');
  centerTitle.setAttribute('class', 'ring-center-label');
  centerTitle.setAttribute('x', String(cx));
  centerTitle.setAttribute('y', String(cy - 4));
  centerTitle.textContent = '近7天';
  svg.appendChild(centerTitle);
  const centerRange = document.createElementNS('http://www.w3.org/2000/svg', 'text');
  centerRange.setAttribute('class', 'ring-center-range');
  centerRange.setAttribute('x', String(cx));
  centerRange.setAttribute('y', String(cy + 14));
  centerRange.textContent = `${pad(days[0].getMonth() + 1)}-${pad(days[0].getDate())} – ${pad(days[6].getMonth() + 1)}-${pad(days[6].getDate())}`;
  svg.appendChild(centerRange);

  const legendLabels = [];
  for (let band = 0; band < bands; band += 1) {
    const start = pad(band * step);
    const end = pad(band * step + step);
    legendLabels.push(`${start}–${end}`);
  }
  const legend = el('div', 'ring-legend', `内圈 → 外圈：${legendLabels.join(' / ')} · 越亮数值越大`);
  wrapper.appendChild(legend);
  node.appendChild(wrapper);
}

// 本地模式：和高频词一致的水平条形图，按时间从新到旧列出最新 10 个活跃时段。
function renderTimelineBars(id, pairs, options) {
  const isHeat = !!(options && options.kind === 'heat');
  const active = (pairs || [])
    .map(([ts, value]) => {
      const text = String(ts || '');
      const label = text.length >= 16
        ? `${text.slice(5, 10)} ${text.slice(11, 13)}时`
        : text;
      return { word: label, count: Number(value) || 0, ts: text };
    })
    .filter((row) => row.count > 0)
    .sort((a, b) => String(b.ts).localeCompare(String(a.ts)))
    .slice(0, 10);
  barChart(id, active, isHeat ? '#55b4de' : '#3fc999');
}

// 本地模式：近 7 天活跃时间轴条带。横轴是日期，纵轴是 6 小时时段。
function renderTimelineStrip(id, pairs, bucketHours, options) {
  const node = clearChartForCustom(id);
  if (!node) return;
  const isHeat = !!(options && options.kind === 'heat');
  const step = Number(bucketHours) || 6;
  const bands = Math.max(1, Math.round(24 / step));
  const parseLocal = (text) => {
    const m = String(text || '').match(
      /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?/
    );
    if (!m) return null;
    const d = new Date(
      Number(m[1]), Number(m[2]) - 1, Number(m[3]),
      Number(m[4]), Number(m[5]), Number(m[6] || 0)
    );
    return Number.isFinite(d.getTime()) ? d : null;
  };
  const dateKey = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  const endParsed = parseLocal(options && options.endTs) || new Date();
  const endDate = new Date(endParsed.getFullYear(), endParsed.getMonth(), endParsed.getDate());
  const days = [];
  for (let offset = 6; offset >= 0; offset -= 1) {
    const d = new Date(endDate);
    d.setDate(endDate.getDate() - offset);
    days.push(d);
  }
  const dayKeys = days.map(dateKey);
  const cells = new Map(days.map((d) => [dateKey(d), new Map()]));
  let hasValue = false;
  for (const pair of pairs || []) {
    const d = parseLocal(pair[0]);
    if (!d) continue;
    const key = dateKey(d);
    if (!cells.has(key)) continue;
    const band = Math.floor(d.getHours() / step);
    if (band < 0 || band >= bands) continue;
    const value = Number(pair[1]) || 0;
    if (value > 0) hasValue = true;
    cells.get(key).set(band, value);
  }
  if (!hasValue) {
    const tip = el('div', 'empty', isHeat ? '暂无热度数据' : '暂无新增话题');
    tip.style.cssText = 'height:100%;display:flex;align-items:center;justify-content:center;';
    node.appendChild(tip);
    return;
  }
  const positive = [];
  for (const dayCells of cells.values()) {
    for (const value of dayCells.values()) if (value > 0) positive.push(value);
  }
  const max = Math.max(...positive);
  const min = Math.min(...positive);
  const rgb = isHeat ? '103,232,249' : '74,222,128';
  const weekday = '日一二三四五六';
  const pad = (n) => String(n).padStart(2, '0');
  const slotText = (band) => `${pad(band * step)}–${pad(band * step + step)}`;
  const slotTime = (band) => `${pad(band * step)}:00–${pad(band * step + step)}:00`;
  const todayKey = dateKey(endDate);

  const wrapper = el('div', 'strip-wrap');
  const grid = el('div', 'strip-grid');
  grid.style.gridTemplateRows = `34px repeat(${bands}, minmax(0, 1fr))`;
  grid.style.gridTemplateColumns = `48px repeat(7, minmax(0, 1fr))`;
  grid.appendChild(el('div', 'strip-corner'));

  for (const day of days) {
    const key = dateKey(day);
    const head = el('div', key === todayKey ? 'strip-day is-today' : 'strip-day');
    head.appendChild(el('span', 'strip-day-name', key === todayKey ? '今天' : `周${weekday[day.getDay()]}`));
    head.appendChild(el('span', 'strip-day-date', `${pad(day.getMonth() + 1)}-${pad(day.getDate())}`));
    grid.appendChild(head);
  }

  const tip = el('div', 'strip-tip');
  wrapper.appendChild(grid);
  wrapper.appendChild(tip);
  const positionTip = (event) => {
    const rect = wrapper.getBoundingClientRect();
    let x = event.clientX - rect.left + 12;
    let y = event.clientY - rect.top + 12;
    const width = tip.offsetWidth;
    const height = tip.offsetHeight;
    if (x + width > rect.width - 4) x = event.clientX - rect.left - width - 12;
    if (y + height > rect.height - 4) y = event.clientY - rect.top - height - 12;
    tip.style.left = `${Math.max(4, x)}px`;
    tip.style.top = `${Math.max(4, y)}px`;
  };

  for (let band = 0; band < bands; band += 1) {
    grid.appendChild(el('div', 'strip-time', slotText(band)));
    for (const day of days) {
      const key = dateKey(day);
      const dayCells = cells.get(key) || new Map();
      const value = dayCells.get(band) || 0;
      const cell = el('div', value > 0 ? 'strip-cell' : 'strip-cell is-empty');
      if (value > 0) {
        let ratio;
        if (isHeat) ratio = max === min ? 0.82 : (value - min) / (max - min);
        else ratio = value / max;
        ratio = Math.max(0, Math.min(1, ratio));
        const alpha = 0.22 + ratio * 0.76;
        cell.style.background = `rgba(${rgb}, ${alpha.toFixed(3)})`;
        cell.style.color = alpha >= 0.55 ? '#07110c' : '#e8e8ec';
        cell.textContent = Math.round(value).toLocaleString('zh-CN');
      }
      const dateText = `${day.getFullYear()}-${pad(day.getMonth() + 1)}-${pad(day.getDate())} 周${weekday[day.getDay()]}`;
      const valueText = value > 0
        ? `${isHeat ? '平均热度' : '新上榜话题数'}：${Math.round(value).toLocaleString('zh-CN')}`
        : (isHeat ? '无热度数据' : '新上榜话题数：0');
      const showTip = (event) => {
        tip.textContent = `${dateText}\n${slotTime(band)}\n${valueText}`;
        tip.classList.add('show');
        positionTip(event);
      };
      cell.addEventListener('pointerenter', showTip);
      cell.addEventListener('pointermove', positionTip);
      cell.addEventListener('pointerleave', () => tip.classList.remove('show'));
      grid.appendChild(cell);
    }
  }

  wrapper.appendChild(el('div', 'strip-legend', '每格为 6 小时 · 颜色越亮数值越大'));
  node.appendChild(wrapper);
}

// 本地「新上榜话题数」河流图（ThemeRiver）：横轴时间，按来源堆叠成流带。
function countThemeRiver(id, points, streams) {
  const chart = getChart(id);
  if (!chart) { chartEmpty(id, 'ECharts 未加载'); return; }
  if (!points || !points.length) { chart.clear(); chartEmpty(id, '暂无数据'); return; }
  const sourceStreams = Array.isArray(streams) && streams.length
    ? streams
    : [{
        name: '新上榜话题数',
        points: points.map(([ts, value]) => ({ ts, new_items: Number(value) || 0 })),
      }];
  const activeStreams = sourceStreams.filter((stream) => (
    (stream.points || []).some((row) => (Number(row.new_items) || 0) > 0)
  ));
  if (!activeStreams.length) { chart.clear(); chartEmpty(id, '暂无新增话题'); return; }
  const names = activeStreams.map((stream) => stream.name);
  const data = [];
  for (const stream of activeStreams) {
    for (const row of stream.points || []) {
      data.push([row.ts, Number(row.new_items) || 0, stream.name]);
    }
  }
  data.sort((a, b) => String(a[0]).localeCompare(String(b[0])));
  const legendShow = names.length > 1;
  const option = {
    color: ['#3fc999', '#55b4de', '#e2b85c', '#c58a9e', '#9a88c4', '#c9966b', '#6da7b9', '#e88a8a'],
    backgroundColor: 'transparent',
    tooltip: {
      trigger: 'axis',
      backgroundColor: '#1a1a1d',
      borderColor: '#333338',
      textStyle: { color: '#e8e8ec', fontSize: 12 },
      formatter: (params) => {
        const list = Array.isArray(params) ? params : [params];
        if (!list.length) return '';
        const first = list[0] || {};
        const date = first.axisValueLabel || first.axisValue || (first.value && first.value[0]) || '';
        const lines = list
          .map((param) => {
            const count = Number(param && param.value && param.value[1]) || 0;
            if (count <= 0) return '';
            const name = param.seriesName || (param.value && param.value[2]) || '';
            return `${name}：${count}`;
          })
          .filter(Boolean);
        return [date, ...lines].join('<br/>');
      },
    },
    legend: {
      show: legendShow,
      data: names,
      top: 0,
      left: 'center',
      type: 'scroll',
      itemWidth: 10,
      itemHeight: 8,
      textStyle: { color: '#8a8a90', fontSize: 11 },
    },
    singleAxis: {
      type: 'time',
      top: legendShow ? 34 : 12,
      bottom: 16,
      left: 12,
      right: 16,
      axisLabel: { color: '#8a8a90', fontSize: 11, hideOverlap: true },
      axisTick: { show: false },
      axisLine: { lineStyle: { color: '#333338' } },
      splitLine: { show: false },
      axisPointer: { show: true, type: 'line', lineStyle: { color: 'rgba(255, 255, 255, 0.15)' } },
    },
    series: [{
      id: 'main',
      type: 'themeRiver',
      data,
      label: { show: false },
      itemStyle: { borderColor: 'rgba(10, 10, 11, 0.55)', borderWidth: 1 },
      emphasis: { itemStyle: { shadowBlur: 8, shadowColor: 'rgba(0, 0, 0, 0.35)' } },
      progressive: 0,
    }],
    animationDuration: 450,
    animationDurationUpdate: 400,
    animationEasingUpdate: 'cubicOut',
  };
  chart.setOption(option, true);
}

// 本地「新上榜话题数」日历热力图（备用样式）：横轴日期，纵轴 6 小时时段。
function countHeatmap(id, pairs) {
  const chart = getChart(id);
  if (!chart) { chartEmpty(id, 'ECharts 未加载'); return; }
  if (!pairs || !pairs.length) { chart.clear(); chartEmpty(id, '暂无数据'); return; }
  const slotLabels = ['00-06', '06-12', '12-18', '18-24'];
  const dateKeys = [];
  const dateIndex = new Map();
  const cells = [];
  let maxCount = 0;
  for (const [ts, value] of pairs) {
    const text = String(ts || '');
    const dateKey = text.slice(0, 10);
    const hour = Number(text.slice(11, 13));
    if (!dateKey || !Number.isFinite(hour)) continue;
    if (!dateIndex.has(dateKey)) {
      dateIndex.set(dateKey, dateKeys.length);
      dateKeys.push(dateKey);
    }
    const count = Number(value) || 0;
    maxCount = Math.max(maxCount, count);
    cells.push([dateIndex.get(dateKey), Math.max(0, Math.min(3, Math.floor(hour / 6))), count]);
  }
  if (!dateKeys.length) { chart.clear(); chartEmpty(id, '暂无数据'); return; }
  const option = {
    backgroundColor: 'transparent',
    grid: { left: 10, right: 16, top: 18, bottom: 8, containLabel: true },
    tooltip: {
      trigger: 'item',
      backgroundColor: '#1a1a1d',
      borderColor: '#333338',
      textStyle: { color: '#e8e8ec', fontSize: 12 },
      formatter: (param) => {
        const value = param && param.value;
        if (!value) return '';
        const dateKey = dateKeys[Number(value[0])] || '';
        const slot = slotLabels[Number(value[1])] || '';
        const count = Number(value[2]) || 0;
        return `${dateKey}<br/>${slot}<br/>新上榜话题数：${count}`;
      },
    },
    visualMap: {
      show: false,
      min: 0,
      max: Math.max(1, maxCount),
      inRange: { color: ['#17201c', '#1d3b2b', '#246a43', '#2f9e62', '#3fc999'] },
    },
    xAxis: {
      type: 'category',
      data: dateKeys.map((key) => key.slice(5)),
      axisLabel: { color: '#8a8a90', fontSize: 11, hideOverlap: true },
      axisTick: { show: false },
      axisLine: { lineStyle: { color: '#333338' } },
    },
    yAxis: {
      type: 'category',
      data: slotLabels,
      inverse: true,
      axisLabel: { color: '#8a8a90', fontSize: 11 },
      axisTick: { show: false },
      axisLine: { lineStyle: { color: '#333338' } },
      splitLine: { show: false },
    },
    series: [{
      id: 'main',
      type: 'heatmap',
      data: cells,
      label: {
        show: true,
        formatter: (param) => {
          const count = Number(param && param.value && param.value[2]) || 0;
          return count > 0 ? String(count) : '';
        },
        color: '#eefbf2',
        fontSize: 11,
      },
      itemStyle: { borderColor: '#0f1111', borderWidth: 1.5 },
      emphasis: { itemStyle: { borderColor: '#67e8f9', borderWidth: 1.5 } },
      progressive: 0,
    }],
    animationDuration: 450,
    animationDurationUpdate: 400,
    animationEasingUpdate: 'cubicOut',
  };
  chart.setOption(option, true);
}

function barChart(id, items, color) {
  const chart = getChart(id);
  if (!chart) { chartEmpty(id, 'ECharts 未加载'); return; }
  if (!items || !items.length) { chart.clear(); chartEmpty(id, '暂无数据'); return; }
  const top = items.slice(0, 12).reverse();
  const option = {
    backgroundColor: 'transparent',
    animationDuration: 450,
    animationDurationUpdate: 400,
    animationEasingUpdate: 'cubicOut',
    grid: { left: 10, right: 26, top: 10, bottom: 8, containLabel: true },
    tooltip: {
      trigger: 'axis',
      axisPointer: { type: 'shadow' },
      backgroundColor: '#1a1a1d',
      borderColor: '#333338',
      textStyle: { color: '#e8e8ec' },
    },
    xAxis: { type: 'value', axisLabel: { color: '#8a8a90' }, splitLine: { lineStyle: { color: 'rgba(255, 255, 255, 0.05)' } } },
    yAxis: {
      type: 'category',
      data: top.map((it) => shortTitle(it.word, 10)),
      axisLabel: { color: '#cfcfd6', fontSize: 11 },
      axisLine: { lineStyle: { color: '#333338' } },
      axisTick: { show: false },
      splitLine: { lineStyle: { color: 'rgba(255, 255, 255, 0.05)' } },
    },
    series: [{
      type: 'bar',
      data: top.map((it) => Number(it.count) || 0),
      barMaxWidth: 9,
      showBackground: true,
      backgroundStyle: { color: 'rgba(255, 255, 255, 0.04)', borderRadius: [0, 4, 4, 0] },
      itemStyle: { color: color || '#3fc999', borderRadius: [0, 4, 4, 0] },
    }],
  };
  // 同类型柱子合并更新，切来源/切词频时保持过渡动画；跨图表类型才整体重建。
  let notMerge = false;
  try {
    const current = chart.getOption();
    const prevType = current && current.series && current.series[0] && current.series[0].type;
    notMerge = !!prevType && prevType !== 'bar';
  } catch (_err) {
    notMerge = false;
  }
  chart.setOption(option, notMerge);
}

function renderMetrics(containerId, items) {
  const box = document.getElementById(containerId);
  box.innerHTML = '';
  items.forEach(({ label, value }) => {
    // 空值统一渲染成「空白占位」：不是留空 div（会塌成 0 高），而是撑住一行的不可见字符，
    // 这样占位态和数据到齐后的高度完全一致
    const text = (value === undefined || value === null || value === '') ? '\u00a0' : value;
    const cell = el('div', 'metric');
    cell.append(el('div', 'metric-label', label), el('div', 'metric-value', text));
    box.appendChild(cell);
  });
}

// 数据还没到就先按最终布局占好位置（数值留白）：
// 否则指标行会"数据到齐才突然出现"，整页高度跳一下。
function renderMetricsPlaceholder(containerId, labels) {
  const box = document.getElementById(containerId);
  if (!box || box.children.length) return;      // 已经有指标了就别动
  renderMetrics(containerId, labels.map((label) => ({ label, value: '' })));
}

// 慢加载才值得显示骨架：150ms 内就拿到数据的话，骨架只会闪一帧，比不显示还难受。
// 返回一个 cancel，数据回来后调用即可取消这次骨架。
function scheduleSkeleton(render, delay = 160) {
  const timer = window.setTimeout(render, delay);
  return () => window.clearTimeout(timer);
}

// 列表骨架屏：行结构与真实列表一致（名次 + 标题条 + 副标题条），
// 加载前后高度/滚动条都相同，不会出现"先塌成一行『加载中…』再撑开"的跳动。
function renderListSkeleton(box, rows = 10) {
  if (!box) return;
  box.innerHTML = '';
  for (let i = 0; i < rows; i += 1) {
    const row = el('div', 'row sk-row');
    row.appendChild(el('span', 'row-rank', String(i + 1).padStart(2, '0')));
    const main = el('div', 'row-main');
    main.appendChild(el('span', 'sk-bar'));
    main.appendChild(el('span', 'sk-bar sk-bar-sm'));
    row.appendChild(main);
    box.appendChild(row);
  }
}

// 表格骨架屏（任务监控）：占位行与真实行等高
function renderTableSkeleton(tbody, rows = 6) {
  if (!tbody) return;
  tbody.innerHTML = '';
  for (let i = 0; i < rows; i += 1) {
    const tr = el('tr', 'sk-row-tr');
    const td = el('td');
    td.colSpan = 6;
    td.appendChild(el('span', 'sk-bar'));
    tr.appendChild(td);
    tbody.appendChild(tr);
  }
}

// ---------------------------------------------------------------------------
// 网络看板
// ---------------------------------------------------------------------------
// 每个筛选组合（数据源 + Top N + 词频范围）最近一次成功的看板数据。
// 切回之前看过的组合时先用它秒出，再在后台拉最新数据替换（stale-while-revalidate），
// 这样"切换数据源"在视觉上立刻响应，不必干等一次网络往返。
const dashboardCache = new Map();
const DASHBOARD_CACHE_MAX = 12;
let dashboardRequestSeq = 0;

// Top N 滑杆的三个刻度：最少 5、最多 50、步长 5
const TOPN_MIN = 5;
const TOPN_MAX = 50;
const TOPN_STEP = 5;

// 滑杆量程：最多 50；实际条数不足时按 5 的整数倍向下取（12 条 → 10，30 条 → 30）
function topnCeiling(available) {
  if (!available) return TOPN_MAX;                 // 还没数据：先给满量程，别把滑杆锁死
  const floored = Math.floor(available / TOPN_STEP) * TOPN_STEP;
  return Math.max(TOPN_MIN, Math.min(TOPN_MAX, floored));
}

// 当前实际显示几条：用户的选择（topN）夹在「5 .. 量程」之间。
// topN 存的是用户意图，不因为这次数据少就被改小——否则切一次数据少的数据源，
// 用户原来选的 50 会被永久压成 10，切回来也回不去了。
function shownTopN(available) {
  return Math.max(TOPN_MIN, Math.min(topN, topnCeiling(available)));
}

// 滑杆：量程跟着实际条数走（30 条就只能拖到 30），跨度固定 5，
// 位置永远对应"实际显示几条"，--fill 也要跟着重算。
function syncTopnSlider(available) {
  const slider = document.getElementById('topn');
  if (!slider) return;
  const min = String(TOPN_MIN);
  const max = String(topnCeiling(available));
  const step = String(TOPN_STEP);
  const shown = String(shownTopN(available));
  if (slider.min !== min) slider.min = min;
  if (slider.max !== max) slider.max = max;
  if (slider.step !== step) slider.step = step;
  if (slider.value !== shown) slider.value = shown;
  // 程序改完 value/max 必须重算一次 --fill：绿色已选段是按 --fill 画的，
  // 不刷新就会出现"绿条和白球对不上位置"的错位
  syncRangeFill(slider);
  const label = document.getElementById('topn-value');
  if (label && label.textContent !== shown) label.textContent = shown;
}

function dashboardQuery() {
  // 永远按「滑杆上限」拉数据：这样手里总有 50 条可切，
  // 滑到某个值时前端自己截断，"TOP N" 才和实际条数一致（以前是服务端按 N 截，
  // 数据源不够时标题写着 TOP 50、列表却只有十几行）。
  const query = [`top=${TOPN_MAX}`, `scope=${encodeURIComponent(scope)}`];
  if (source) query.push(`source=${encodeURIComponent(source)}`);
  return query.join('&');
}

function cacheDashboard(key, data) {
  dashboardCache.set(key, data);
  if (dashboardCache.size > DASHBOARD_CACHE_MAX) {
    const oldest = dashboardCache.keys().next().value;
    dashboardCache.delete(oldest);
  }
}

// 服务端把「每个数据源各自的榜单」一次性带回来了（hotlists）：
// 存到本地，切数据源时直接换字典，不用再发请求。
const hotlistsBySource = new Map();

function ingestHotlists(payload) {
  const map = payload && payload.hotlists;
  if (map && typeof map === 'object') {
    Object.keys(map).forEach((code) => {
      const list = Array.isArray(map[code]) ? map[code] : [];
      hotlistsBySource.set(code, list);
    });
  }
  ingestBoard(payload);            // 顺手把全源合并榜缓存一份（"全部"视图要用）
}

// 当前数据源该显示的那份榜单（本地字典优先，取不到才退回响应里那一份）
function hotlistForSource(code) {
  if (!code) return [];
  const local = hotlistsBySource.get(code);
  if (Array.isArray(local) && local.length) return local;
  return (dashboard && dashboard.hotlist) || [];
}

// 正在拉取的榜单键（'all' 或数据源码名；null 表示没在拉），用来显示"加载中…"而不是"暂无数据"
let boardLoadingKey = null;

// 全源合并榜（"全部"视图用）。服务端只在 source 为空时才计算 board，
// 切到某个数据源之后返回的 board 是空数组 —— 所以必须把"全部"那份缓存下来，
// 否则从某个源切回"全部"时榜单会变成"暂无数据"。
let aggregateBoard = [];

function ingestBoard(payload) {
  const board = payload && payload.board;
  if (Array.isArray(board) && board.length) aggregateBoard = board;
}

// "全部"视图的榜单：当前响应里有就用它，没有就用缓存的全源合并榜
function boardRowsFor(data, isAll) {
  if (!isAll) return hotlistForSource(source);
  const own = (data && data.board) || [];
  return own.length ? own : aggregateBoard;
}

// 全源榜单：首屏画完之后在后台拉一次（5 分钟一次就够，服务端也是 5 分钟缓存）。
// 单独一个请求，绝不挡住看板首屏——之前把它塞进 /api/dashboard，算得慢就整页转圈。
let hotlistsFetchedAt = 0;
let hotlistsFetching = false;
const HOTLISTS_TTL_MS = 5 * 60 * 1000;

function ensureHotlists(force) {
  if (hotlistsFetching) return;
  const fresh = Date.now() - hotlistsFetchedAt < HOTLISTS_TTL_MS;
  if (!force && fresh && hotlistsBySource.size) return;
  hotlistsFetching = true;
  const modeAtStart = renderDataMode;
  window.netana.get(`/api/hotlists?top=${TOPN_MAX}`)
    .then((res) => {
      // 请求期间切了数据模式，别把旧数据池的榜单灌回来。
      if (renderDataMode !== modeAtStart) return;
      ingestHotlists(res);
      hotlistsFetchedAt = Date.now();
      // 拿到新榜单后按当前选择重画一次（用户此刻可能正停在某个数据源上）
      if (source && currentPage === 'dashboard') renderDashboard();
    })
    .catch(() => { /* 失败无所谓：切数据源时会退回按源请求 */ })
    .finally(() => { hotlistsFetching = false; });
}

async function loadDashboard() {
  const requestId = ++dashboardRequestSeq;
  const modeAtStart = renderDataMode;
  const key = dashboardQuery();
  const cached = dashboardCache.get(key);
  if (cached) {
    // 先渲染缓存（同一筛选组合的旧数据），避免"点了没反应"
    dashboard = cached;
    ingestHotlists(cached);
    renderDashboard();
  } else if (!dashboard) {
    // 首次加载且没有缓存：先按最终布局占位（指标行 + 榜单骨架屏），
    // 否则数据到齐时指标行和列表会突然出现，页面高度跳一下
    renderMetricsPlaceholder('metrics-dash', ['最新批次条目', '累计记录', '采集批次', '覆盖数据源']);
    const boardBox = $('#board-rows');
    if (boardBox && !boardBox.querySelector('.row')) renderListSkeleton(boardBox, 8);
  }
  // 看门狗：服务端要是算得太慢，别让界面无限转圈——8 秒就给用户一句明确提示，
  // 数据到了照样会替换（只是告诉他"不是卡死，是在等服务端"）
  const watchdog = window.setTimeout(() => {
    if (requestId !== dashboardRequestSeq || renderDataMode !== modeAtStart) return;
    if (!dashboard) flashStatus('connecting', '看板响应较慢（服务端在算数据），已发出请求，稍等…');
    else flashStatus('connecting', '看板刷新较慢，先显示上一批数据…');
  }, 8000);
  try {
    const data = await window.netana.get(`/api/dashboard?${key}`);
    // 请求期间数据模式 / 数据源 / 范围可能已经变了；旧响应不能把新模式的界面覆盖掉。
    if (requestId !== dashboardRequestSeq || renderDataMode !== modeAtStart
        || dashboardQuery() !== key) return;
    cacheDashboard(key, data);
    ingestHotlists(data);
    dashboard = data;
    // 直接交给 renderDashboard()：它内部按「顶部指标 / 榜单 / 趋势 / 词频 / 数据源」分块比对，
    // 内容没变的分块不会重画。这里不要再自己判「内容是否一样」—— 切数据源时如果新旧两批
    // 恰好都为空（只有 generated_at 不同），判成「没变」就会连标题一起不更新，留下
    // 「标题写着 weibo、数据其实已经是全部」的错位。
    renderDashboard();
  } catch (err) {
    if (requestId !== dashboardRequestSeq || renderDataMode !== modeAtStart
        || dashboardQuery() !== key) return;
    // 别把渲染异常吞掉：之前只在没有旧数据时才提示状态栏，渲染报错会变成"页面空白但没提示"
    console.error('[dashboard] 加载或渲染失败', err);
    if (!dashboard) flashStatus('error', `看板加载失败：${humanError(err)}`);
  } finally {
    window.clearTimeout(watchdog);
  }
}

// 把 IPC / 网络错误翻成一句人话（Electron 的 invoke 会把主进程错误包一层英文壳，
// 直接怼到状态栏上既长又看不懂，例如：
// "Error invoking remote method 'api:get': Error: net::ERR_CONNECTION_REFUSED"）
function humanError(err) {
  const raw = String((err && err.message) || err || '').trim();
  const text = raw
    .replace(/^Error invoking remote method '[^']*':\s*/, '')
    .replace(/^(?:Error|error):\s*/, '');
  if (/ERR_CONNECTION_REFUSED|ERR_CONNECTION_RESET|ERR_CONNECTION_CLOSED|ERR_EMPTY_RESPONSE/i.test(text)) {
    return '连不上数据服务（隧道未就绪，稍后会自动重试）';
  }
  if (/ERR_NAME_NOT_RESOLVED|ERR_ADDRESS_UNREACHABLE|ERR_INTERNET_DISCONNECTED/i.test(text)) {
    return '数据服务不可达（检查网络或隧道）';
  }
  if (/ERR_TIMED_OUT|ETIMEDOUT|timeout|timed out/i.test(text)) {
    return '数据服务响应超时';
  }
  if (/ERR_UNSAFE_PORT/i.test(text)) return '数据服务地址配置有误';
  return text || '未知错误';
}

function smoothScrollToTop(node) {
  if (!node) return;
  if (typeof node.scrollTo === 'function') {
    node.scrollTo({ top: 0, behavior: 'smooth' });
  } else {
    node.scrollTop = 0;
  }
}

// 切换数据源 / 词频范围后重新拉数据：整页和框内滚动条都回到最顶端。
// 两次滚动的问题：页面在切换瞬间先滑一次，数据回来后又把页面"恢复旧位置再滑一次"，
// 看起来就是滚了两次。所以这里只让整页滑一次，框内（内容会被重建、滚动被重置）
// 在数据渲染完的同一帧里恢复位置再滑回顶，全程各只动一次。
//
// 一旦用户在这期间自己动手滚了框（滚轮 / 触摸 / 点击 / 按键），就立刻放弃自动回顶，
// 绝不把用户拽回顶部——自动回顶只是"没人干预时的默认动作"。
const DASHBOARD_BOX_INPUT = ['wheel', 'pointerdown', 'touchstart', 'keydown'];

async function reloadDashboardTop() {
  const finish = beginDashboardScroll();
  await loadDashboard();                   // 数据到达 → 卡片内容重建，框内滚动被打回 0
  finish();
}

// 只做「滚回顶部」这件事（源切换时榜单已经即时更新，不需要再等整卡数据）。
// 返回一个收尾函数：数据到齐（或不再需要）后调一次，负责把框内滚动复位。
function beginDashboardScroll() {
  const main = document.querySelector('.main-scroll-container');
  const boxes = Array.from(document.querySelectorAll('#page-dashboard .card-body'));
  const savedBoxes = boxes.map((node) => ({ node, top: node.scrollTop }));

  let cancelled = false;
  const cancel = () => { cancelled = true; };
  const unbind = () => boxes.forEach((node) => {
    DASHBOARD_BOX_INPUT.forEach((type) => node.removeEventListener(type, cancel));
  });
  boxes.forEach((node) => {
    DASHBOARD_BOX_INPUT.forEach((type) => node.addEventListener(type, cancel, { passive: true }));
  });

  if (main) smoothScrollToTop(main);       // 整页：点击后立刻开始，只滑这一次

  return function finish() {
    if (cancelled) { unbind(); return; }   // 用户已经开始自己滚了，后面全部不干预
    requestAnimationFrame(() => {
      if (cancelled) { unbind(); return; }
      savedBoxes.forEach(({ node, top }) => {
        if (!node.isConnected || top <= 0) return;
        const maxTop = Math.max(0, node.scrollHeight - node.clientHeight);
        if (maxTop > 0) node.scrollTop = Math.min(top, maxTop);   // 先回到原位（同一帧内，看不到跳变）
      });
      savedBoxes.forEach(({ node }) => {
        if (node.isConnected) smoothScrollToTop(node);            // 再平滑回顶，框内也只滑一次
      });
    });
    // 兜底：动画结束后若仍在中间位置（极少数被打断的情况）才落到最顶端；
    // 用户中途滚过的就直接放行，不做任何纠正
    setTimeout(() => {
      unbind();
      if (cancelled) return;
      boxes.forEach((node) => {
        if (node.isConnected && node.scrollTop > 0) node.scrollTop = 0;
      });
    }, 800);
  };
}

// 切换数据源时只更新「图表 + 高频词 + 词云」：
// 用两个轻量接口并行拿（服务端 5 分钟缓存），谁先回来先画谁——
// 以前是等一次整卡 /api/dashboard 回来才一起重画，所以榜单秒变、图表却要等很久。
let chartsRefreshToken = 0;
async function refreshSourceCharts() {
  const token = ++chartsRefreshToken;
  const wanted = source;
  const scopeEnc = encodeURIComponent(scope);
  const srcEnc = encodeURIComponent(wanted);
  const jobs = [
    window.netana.get(`/api/trend?source=${srcEnc}`)
      .then((trend) => {
        if (token !== chartsRefreshToken || !trend) return;
        dashboard = { ...(dashboard || {}), trend };
        redrawTrendChart();
      }),
    window.netana.get(`/api/words?source=${srcEnc}&scope=${scopeEnc}&limit=120`)
      .then((payload) => {
        if (token !== chartsRefreshToken || !payload) return;
        const words = payload.words || [];
        dashboard = { ...(dashboard || {}), words, cloud: words.slice(0, 60), segmenter: payload.segmenter || '' };
        redrawWordsChart();
      }),
  ];
  await Promise.allSettled(jobs);
}

// 只重画趋势/高频词各自的部分，避免两个接口先后返回时把另一张图重复重绘两次。
function redrawTrendChart() {
  if (currentPage !== 'dashboard') return;
  drawnDashboard.trend = '';
  renderDashboard();
}

function redrawWordsChart() {
  if (currentPage !== 'dashboard') return;
  drawnDashboard.words = '';
  renderDashboard();
}

// 顶栏只显示时间本身（当天 15:24:12；不是当天补「月-日」），完整时间戳放 title
function formatCollectedAt(text) {
  const raw = String(text || '').trim();
  if (!raw) return '—';
  const match = raw.match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}:\d{2}(?::\d{2})?)$/);
  if (!match) return raw;
  const now = new Date();
  const today = `${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
  const day = `${match[2]}-${match[3]}`;
  return day === today ? match[4] : `${day} ${match[4]}`;
}

function renderUpdatedAt() {
  const data = dashboard || {};
  $('#updated').textContent = formatCollectedAt(data.generated_at);
}

// 首帧就绪：第一块真实内容画完之后隐藏启动加载页，并通知主进程兜底显示窗口。
// 窗口通常已由 ready-to-show 打开，用户先看到加载动画，再看到完整看板。
let firstPaintSent = false;
let firstScreenDrawn = false;         // 首屏是否已经真正画过一次
const BOOT_SPLASH_MIN_MS = 3000;
const BOOT_SPLASH_STABLE_MS = 1000;
const BOOT_SPLASH_SLOW_FRAME_MS = 40;
const BOOT_MAIN_PING_MS = 200;
const BOOT_MAIN_SLOW_MS = 90;
const bootSplashStartedAt = performance.now();
let bootSplashHidden = false;
let bootSplashWatchStarted = false;
let bootSplashStableSince = 0;
let bootMainStableSince = 0;
let bootMainWatchStarted = false;
let bootLastRenderAt = 0;

function hideBootSplash() {
  if (bootSplashHidden) return;
  bootSplashHidden = true;
  try {
    if (window.netana && typeof window.netana.splashHidden === 'function') {
      window.netana.splashHidden();
    }
  } catch (_err) { /* ignore */ }
  const splash = document.getElementById('boot-splash');
  if (!splash) return;
  splash.classList.add('is-hidden');
  window.setTimeout(() => {
    if (splash.parentNode) splash.parentNode.removeChild(splash);
  }, 480);
}

// 主进程同步写大缓存时会短暂卡住，单看 rAF 帧不一定能完全反映；
// 启动页阶段同时周期性 ping 主进程，往返超过阈值就重新等待稳定。
async function watchBootMainHealth() {
  if (bootMainWatchStarted) return;
  if (!window.netana || typeof window.netana.mainPing !== 'function') return;
  bootMainWatchStarted = true;
  while (!bootSplashHidden) {
    const startedAt = performance.now();
    try {
      await window.netana.mainPing();
      const rtt = performance.now() - startedAt;
      if (rtt <= BOOT_MAIN_SLOW_MS) {
        if (!bootMainStableSince) bootMainStableSince = performance.now();
      } else {
        bootMainStableSince = 0;
      }
    } catch (_err) {
      bootMainStableSince = 0;
    }
    await new Promise((resolve) => window.setTimeout(resolve, BOOT_MAIN_PING_MS));
  }
}

// 首屏数据画完后不立刻露界面：要求主线程连续约 1 秒没有明显掉帧/长任务，
// 让第一次启动时的数据解析、布局和图表动画先稳定下来。受限设备直接进设置页时也走这里。
function watchBootSplashStability() {
  if (bootSplashWatchStarted || bootSplashHidden) return;
  bootSplashWatchStarted = true;
  let last = performance.now();
  const tick = (now) => {
    if (bootSplashHidden) return;
    const dt = now - last;
    last = now;
    const elapsed = now - bootSplashStartedAt;
    const pageReady = !document.body.classList.contains('access-pending')
      && (firstScreenDrawn || accessState !== 'ok');
    const mainStable = typeof window.netana.mainPing !== 'function'
      || (!!bootMainStableSince && now - bootMainStableSince >= BOOT_SPLASH_STABLE_MS);
    // 最近一次看板重绘也可能刚启动了图表补间动画；等这轮动画也稳定下来
    const recentlyRendered = !!bootLastRenderAt && now - bootLastRenderAt < BOOT_SPLASH_STABLE_MS;
    if (!pageReady || elapsed < BOOT_SPLASH_MIN_MS || dt > BOOT_SPLASH_SLOW_FRAME_MS
        || !mainStable || recentlyRendered) {
      bootSplashStableSince = 0;
    } else if (!bootSplashStableSince) {
      bootSplashStableSince = now;
    } else if (now - bootSplashStableSince >= BOOT_SPLASH_STABLE_MS) {
      hideBootSplash();
      return;
    }
    window.requestAnimationFrame(tick);
  };
  window.requestAnimationFrame(tick);
}

function maybeHideBootSplash() {
  // 只启动稳定性观察；真正的隐藏由连续稳定帧决定
  watchBootSplashStability();
}

function notifyFirstPaint() {
  if (firstPaintSent) return;
  firstPaintSent = true;
  maybeHideBootSplash();
  try {
    if (window.netana && window.netana.firstPaint) window.netana.firstPaint();
  } catch (_err) { /* 通知失败不影响使用，主进程有兜底定时器 */ }
}

// 上一次真正画到屏幕上的内容指纹：**没变的分块不重画**。
// 整块重画代价很高（ECharts setOption(notMerge) 会让曲线/柱子从零重新动画，
// 词云还要重新螺旋排版）；而定时刷新、切回看板页这些场景里，数据往往只有采集时间变了，
// 内容没变却整页重画一遍，看起来就是画面闪一下。
let drawnDashboard = { head: '', board: '', trend: '', words: '', sources: '' };

// 用户滚动期间不要把新数据、图表重绘和列表刷新塞进同一帧；
// 先记下待重绘，等滚动停止（body.is-scrolling 摘掉）后再统一处理。
let dashboardRenderPending = false;

function flushDeferredDashboardRender() {
  if (!dashboardRenderPending) return;
  dashboardRenderPending = false;
  if (currentPage === 'dashboard') renderDashboard();
}

function renderDashboard() {
  if (document.body && document.body.classList.contains('is-scrolling')) {
    dashboardRenderPending = true;
    return;
  }
  dashboardRenderPending = false;
  const data = dashboard || {};
  const overview = data.overview || {};
  const sources = data.sources || [];
  const isAll = source === '';
  // "全部"视图用全源合并榜（当前响应没有就用缓存的那份），单源用本地字典
  const rows = boardRowsFor(data, isAll);
  // 滑杆刻度固定 5..50（位置=用户选的数量）；"实际能显示几条"另算，只影响列表和标题
  syncTopnSlider(rows.length);
  const shownTop = shownTopN(rows.length);

  const headSig = sig(data.generated_at, overview.latest_count, overview.rows, overview.batches,
    overview.sources, sources.length, topN, source, shownTop);
  if (headSig !== drawnDashboard.head) {
    renderMetrics('metrics-dash', [
      { label: '最新批次条目', value: overview.latest_count ?? '—' },
      { label: '累计记录', value: overview.rows ?? '—' },
      { label: '采集批次', value: overview.batches ?? '—' },
      { label: '覆盖数据源', value: overview.sources ?? '—' },
    ]);
    syncSourceSelect(sources);
    // 标题里的数字 = 眼前真正能看到的条数（数据比滑杆值还少时按实际条数写）
    const boardTop = rows.length ? Math.min(shownTop, rows.length) : shownTop;
    const wordsTop = (data.words || []).length
      ? Math.min(shownTop, (data.words || []).length)
      : shownTop;
    $('#board-title').textContent = isAll
      ? `跨平台热点 TOP ${boardTop}`
      : `实时热点 TOP ${boardTop} · ${source}`;
    $('#words-title').textContent = `高频词 TOP ${wordsTop}`;
    drawnDashboard.head = headSig;
  }
  renderUpdatedAt();               // 纯文本，代价为零，每次都跟上最新的采集时间

  // 数据是按上限拉的，切滑杆不需要重新请求；签名里必须带上列表内容本身，
  // 只比长度的话「条数没变但内容更新了」（比如新一批热点）就不会重画。
  const shownRows = rows.slice(0, shownTop);
  const boardSig = sig(isAll, shownRows.length, shownTop, shownRows[0] && shownRows[0].url,
    shownRows[shownRows.length - 1] && shownRows[shownRows.length - 1].url, data.generated_at);
  if (boardSig !== drawnDashboard.board) {
    renderBoard(data, isAll);
    drawnDashboard.board = boardSig;
  }
  const trendSig = sig(((data.trend || {}).labels || []).join(","), data.generated_at);
  if (trendSig !== drawnDashboard.trend) {
    renderTrend(data.trend || {});
    drawnDashboard.trend = trendSig;
  }
  const shownWords = (data.words || []).slice(0, Math.min(topN, (data.words || []).length));
  const wordsSig = sig(shownWords.length, topN, (data.cloud || []).length, data.generated_at);
  if (wordsSig !== drawnDashboard.words) {
    renderWords(data);
    drawnDashboard.words = wordsSig;
  }
  const sourcesSig = sig(sources.length, sources.map((s) => s.source).join(","), data.generated_at);
  if (sourcesSig !== drawnDashboard.sources) {
    renderSources(sources);
    drawnDashboard.sources = sourcesSig;
  }

  // 记录最近一次重绘时间，启动页稳定性判断会等这轮图表动画也结束
  bootLastRenderAt = performance.now();
  // 首屏第一块内容画完 → 通知主进程可以把窗口显示出来了
  firstScreenDrawn = true;
  notifyFirstPaint();
}

function syncSourceSelect(sources) {
  const select = $('#source-select');
  const wanted = 1 + sources.length;
  if (select.options.length !== wanted) {
    select.innerHTML = '';
    const all = el('option', null, '全部');
    all.value = '';
    select.appendChild(all);
    sources.forEach((s) => {
      // 下拉框显示原始英文数据源名（label 是中文展示名，只在概览卡片里用）
      const opt = el('option', null, s.source);
      opt.value = s.source;
      select.appendChild(opt);
    });
  }
  select.value = source;
  // 自绘下拉框同步选项与当前值
  refreshDropdown('source-select');
}

function renderBoard(data, isAll) {
  const box = $('#board-rows');
  box.innerHTML = '';
  // 服务端按上限（50）返回，这里按"实际能显示几条"截断，保证 TOP N 就是眼前的行数
  // "全部"视图用全源合并榜（当前响应没有就用缓存的那份），单源用本地字典
  const all = boardRowsFor(data, isAll);
  const list = all.slice(0, shownTopN(all.length));
  $('#board-count').textContent = list.length ? `${list.length} 条` : '';
  if (!list.length) {
    // 正在按源/全法拉取时显示"加载中"，别让用户以为真的没数据
    const key = isAll ? 'all' : source;
    const waiting = boardLoadingKey !== null && boardLoadingKey === key;
    box.appendChild(el('div', 'empty', waiting ? '加载中…' : '暂无数据'));
    return;
  }
  list.forEach((item, index) => {
    const row = el('div', 'row');
    row.appendChild(el('span', 'row-rank', String(index + 1).padStart(2, '0')));
    // NEW 徽标：序号和标题之间，只出现在新上榜的那一行；
    // 不给所有行预留空列，别的行标题位置原样不动
    if (!isAll && item.is_new) row.appendChild(el('span', 'badge badge-new', 'NEW'));

    const main = el('div', 'row-main');
    // 标题行：标题独占一行，过长时自己省略
    const titleLine = el('div', 'row-title-line');
    const title = el('a', 'row-title', item.title || '');
    // 标题只显示一行（超出省略号）：被截断时用自绘气泡显示完整标题
    if (item.title) {
      title.dataset.tip = item.title;
      title.dataset.tipOverflow = '1';
    }
    if (safeHref(item.url)) {
      title.href = safeHref(item.url);
      title.target = '_blank';
      title.rel = 'noopener noreferrer';
    }
    titleLine.appendChild(title);
    main.appendChild(titleLine);

    const meta = el('div', isAll ? 'row-meta row-meta-sources' : 'row-meta');
    if (isAll) {
      (item.sources || []).forEach((src) => meta.appendChild(el('span', 'badge', src)));
      if (item.platform_count) meta.appendChild(el('span', 'muted', `${item.platform_count} 平台`));
    }
    if (meta.childNodes.length) main.appendChild(meta);
    row.appendChild(main);

    // 追踪按钮：跳到事件追踪页并选中该热点所属的事件（与 origin 一致）
    const track = el('span', 'row-track', '追踪');
    track.addEventListener('click', (event) => {
      event.stopPropagation();
      focusEventForTopic(`${item.source || ''}::${item.url || ''}`, item.title || '');
    });
    row.appendChild(track);

    // 汇总榜直接显示加权热度值，不再显示「指数」标签；榜单本身仍按同一个加权分数排序。
    row.appendChild(el('span', 'row-heat', String(item.heat ?? '—')));
    box.appendChild(row);
  });
  syncBoardHeatWidth(box, list);
}

// 按当前榜单里最长的热度文本决定右侧数值列宽度：
// 追踪按钮保持同一列对齐，同时按钮到右边缘的距离随实际数字长度自适应。
function syncBoardHeatWidth(box, list) {
  if (!box || !list || !list.length) return;
  const probe = el('span', 'row-heat');
  probe.style.cssText = 'position:fixed;left:-10000px;top:0;visibility:hidden;pointer-events:none;flex:0 0 auto;width:auto;text-align:left;';
  document.body.appendChild(probe);
  let widest = 0;
  for (const item of list) {
    probe.textContent = String(item.heat ?? '—');
    widest = Math.max(widest, probe.getBoundingClientRect().width);
  }
  probe.remove();
  box.style.setProperty('--row-heat-width', `${Math.max(20, Math.ceil(widest) + 1)}px`);
}

// 热点 → 事件追踪页：选中包含该热点（source::url）的事件
function focusEventForTopic(topicKey, title) {
  pendingFocus = topicKey;
  pendingFocusTitle = String(title || '');
  currentEventKey = '';
  // 与 origin 一致：从看板追踪跳过来时默认取消「仅展示有动态发展的事件」，
  // 否则单条话题的事件会被过滤掉，跳转就找不到目标
  const dynamicBox = $('#events-dynamic');
  if (dynamicBox) {
    dynamicBox.value = '0';            // 放开动态过滤（改成下拉后按值设置）
    refreshDropdown('events-dynamic');
  }
  events = [];                       // 强制重拉，保证拿到带 member_keys 的列表
  switchPage('events');              // events 为空 → switchPage 会自动 loadEvents()
}

// 标题归一化：去掉空白与标点，只留文字（用于热点标题 ≈ 事件标题的兜底匹配）
function normTitle(text) {
  return String(text || '').toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '');
}

// 二字组包含度（0~1）：比整串相等更宽容，能容忍看板标题被截断/多出前后缀
function titleSimilarity(left, right) {
  const a = normTitle(left);
  const b = normTitle(right);
  if (!a || !b) return 0;
  if (a === b) return 1;
  const grams = (text) => {
    const set = new Set();
    for (let i = 0; i < text.length - 1; i += 1) set.add(text.slice(i, i + 2));
    return set;
  };
  const setA = grams(a);
  const setB = grams(b);
  let shared = 0;
  setA.forEach((gram) => { if (setB.has(gram)) shared += 1; });
  return shared / Math.min(setA.size, setB.size);
}

// 把看板热点的 source::url 解析成所属事件的 key：
//   1) 事件列表里的 member_keys（最快，绝大多数情况够用）
//   2) 服务端 /api/event_by_topic 反查（覆盖「话题被条数上限截断 / 冷源话题」的情况）
//   3) URL 对不上（链接改版 / 短链 / 聚合榜换了代表链接）→ 用标题兜底匹配
async function resolveEventKey(focus, focusTitle, hours) {
  const byMembers = events.find((event) => (event.member_keys || []).includes(focus));
  if (byMembers) return byMembers.key;

  try {
    const hit = await window.netana.get(
      `/api/event_by_topic?topic=${encodeURIComponent(focus)}&hours=${hours}`);
    if (hit && hit.key) return hit.key;
  } catch (_err) { /* 本地反查不可用 → 走标题兜底 */ }

  const wanted = normTitle(focusTitle);
  if (wanted) {
    const exact = events.find((event) => normTitle(event.title) === wanted);
    if (exact) return exact.key;
    let best = null;
    let bestScore = 0;
    events.forEach((event) => {
      const score = titleSimilarity(focusTitle, event.title);
      if (score > bestScore) { bestScore = score; best = event; }
    });
    if (best && bestScore >= 0.6) return best.key;
  }
  return '';
}

function renderTrend(trend) {
  const points = (trend.points || []).map((p) => [p.ts, p.new_items]);
  const heat = (trend.heat || []).map((p) => [p.ts, p.avg_heat]);
  const localTrend = Number(trend.bucket_hours) > 1;
  if (localTrend) {
    // 本地新上榜话题数和平均热度都用和高频词一样的水平条形图；平均热度用蓝色区分。
    renderTimelineBars('chart-new', points);
    renderTimelineBars('chart-heat', heat, { kind: 'heat' });
    return;
  }
  // 服务器模式保持原版折线图，不做柱状和移动平均。
  lineChart('chart-new', points);
  lineChart('chart-heat', heat, '#67e8f9');
}

// 词云：从中心向外螺旋找空位摆放（文字一律正向、不旋转、不打散顺序）
// - 词频高的先放、字号更大、颜色更亮（三档：强调绿 / 浅绿 / 暗灰）
// - 放置是确定性的（同样的数据每次位置都一样），放不下就停，不会重叠
function layoutWordCloud(box, words) {
  box.innerHTML = '';
  if (!words.length) {
    box.appendChild(el('span', 'empty', '暂无数据'));
    return { placed: 0 };
  }
  const width = Math.floor(box.clientWidth);
  const height = Math.floor(box.clientHeight);
  // 页面隐藏（display:none）时量不到尺寸：退回成简单换行排版，等下一次渲染再布局
  if (width < 80 || height < 60) {
    words.slice(0, 30).forEach((word) => {
      const span = el('span', 'wc-item wc-item--flow', word.word);
      span.style.fontSize = '1rem';
      box.appendChild(span);
    });
    return { placed: 0 };
  }

  const items = words.slice(0, 30)
    .map((w) => ({ ...w, count: Number(w.count) || 0 }))
    .sort((a, b) => b.count - a.count);      // 词频降序：颜色按名次分档，不受数据分布影响
  const counts = items.map((w) => w.count);
  const low = Math.min(...counts);
  const high = Math.max(...counts);
  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d');

  const GAP = 8;                     // 词与词之间的最小间距
  const cx = width / 2;
  const cy = height / 2;
  // 卡片是横的，云也要横着长：螺旋扫描的横向半径按「卡片长宽比 × 1.6」放大，
  // 让词先往左右铺开、再往上叠，整体呈现横向长方形（而不是挤成接近正方形的一团）
  const boxRatio = width / Math.max(height, 1);
  const aspect = Math.max(1.15, Math.min(1.9, boxRatio * 1.3));

  // 每个词的基准字号 / 颜色（只走绿色系，不掺蓝色）
  const specs = items.map((word, index) => {
    const ratio = high === low
      ? Math.max(0.25, 1 - index / Math.max(items.length, 1))
      : (word.count - low) / (high - low);
    // 名次分档：越靠前越亮越粗（尾部少量灰，让层次不至于糊成一片绿）
    const pos = index / Math.max(items.length, 1);
    let color; let weight;
    if (pos < 0.15) { color = '#3fc999'; weight = 700; }        // 青玉绿
    else if (pos < 0.45) { color = '#34b686'; weight = 600; }   // 深青绿
    else if (pos < 0.72) { color = '#56bfa2'; weight = 550; }   // 浅青绿
    else if (pos < 0.88) { color = '#8bcbb8'; weight = 500; }   // 淡青绿
    else { color = '#9a9aa0'; weight = 450; }                   // 灰（尾部收尾）
    return { word, ratio, color, weight, baseRem: 0.92 + Math.pow(ratio, 0.8) * 1.3 };
  });

  // 给定整体缩放比例，排一次版，返回摆好的词和它们占用的包围盒
  const pack = (scale) => {
    const placed = [];
    const entries = [];
    let minX = Infinity; let minY = Infinity; let maxX = -Infinity; let maxY = -Infinity;
    specs.forEach((spec) => {
      const sizeRem = spec.baseRem * scale;
      // 字号硬夹在 13~38px：自适应放大时不会出现一个词占掉半张卡的情况
      const sizePx = Math.min(38, Math.max(13, sizeRem * 16));
      ctx.font = `${spec.weight} ${sizePx.toFixed(1)}px system-ui, "Segoe UI", sans-serif`;
      const w = Math.ceil(ctx.measureText(spec.word.word).width) + 2;
      const h = Math.ceil(sizePx * 1.2);
      const fits = (x, y) => {
        if (x < 0 || y < 0 || x + w > width || y + h > height) return false;
        for (const p of placed) {
          if (x + w + GAP <= p.x || p.x + p.w + GAP <= x) continue;
          if (y + h + GAP <= p.y || p.y + p.h + GAP <= y) continue;
          return false;
        }
        return true;
      };
      // 螺旋扫描：从中心往外，半径 3px 递增；横向按 aspect 拉宽成椭圆，词云才会偏扁偏宽
      let spot = null;
      const maxR = Math.hypot(width, height) / 2 + Math.max(w, h);
      for (let r = 0; r <= maxR && !spot; r += 3) {
        const steps = Math.max(8, Math.ceil((2 * Math.PI * r) / 12));
        for (let i = 0; i < steps; i += 1) {
          const angle = (i / steps) * Math.PI * 2;
          const x = Math.round(cx + Math.cos(angle) * r * aspect - w / 2);
          const y = Math.round(cy + Math.sin(angle) * r - h / 2);
          if (fits(x, y)) { spot = { x, y }; break; }
        }
      }
      if (!spot) return;                       // 放不下就跳过（不叠、不压缩）
      placed.push({ x: spot.x, y: spot.y, w, h });
      entries.push({ spec, sizeRem, sizePx, spot });
      minX = Math.min(minX, spot.x); minY = Math.min(minY, spot.y);
      maxX = Math.max(maxX, spot.x + w); maxY = Math.max(maxY, spot.y + h);
    });
    const bboxW = Math.max(0, maxX - minX);
    const bboxH = Math.max(0, maxY - minY);
    const covX = bboxW / width;
    const covY = bboxH / height;
    // 以「两个方向里较小的那个」作为评分：横竖都撑起来才算填满
    return { entries, covX, covY, coverage: Math.min(covX, covY) };
  };

  // 自适应放大：目标是一块「横着的长方形」——横向铺到 ~88%，纵向至少 ~68%（别排成一条扁带）
  let best = pack(1);
  for (let scale = 1.04; scale <= 1.5; scale += 0.05) {
    const cand = pack(scale);
    if (cand.entries.length < items.length * 0.85) break;    // 掉词超过 15% 就不再放大
    if (cand.covY > best.covY) best = cand;                  // 优先把纵向也撑起来
    if (cand.covX >= 0.88 && cand.covY >= 0.68) break;
  }

  best.entries.forEach(({ spec, sizePx, spot }) => {
    const span = el('span', 'wc-item', spec.word.word);
    span.style.cssText = `left:${spot.x}px;top:${spot.y}px;font-size:${(sizePx / 16).toFixed(2)}rem;`
      + `color:${spec.color};font-weight:${spec.weight};`;
    span.title = `${spec.word.word} · ${spec.word.count} 次`;
    box.appendChild(span);
  });
  return { placed: best.entries.length, coverage: best.coverage };
}

function renderWords(data) {
  const badWord = (item) => /[|｜]/.test(String((item && item.word) || ''));
  // 竖线不进入词频/词云（上游可能是旧接口或缓存，这里再兜一层）。
  const cleanWords = (data.words || []).filter((item) => !badWord(item));
  const cleanCloud = (data.cloud || []).filter((item) => !badWord(item));
  // 同样按"实际能显示几条"截断（服务端按上限 50 返回）
  const words = cleanWords.slice(0, Math.min(topN, cleanWords.length));
  const cloudWords = cleanCloud.length ? cleanCloud : words;
  barChart('chart-words', words);
  lastCloudWords = cloudWords;          // 窗口尺寸变化时用它重排
  const box = $('#cloud');
  layoutWordCloud(box, cloudWords);
  // 记下这次布局用的容器尺寸：resize 时尺寸没变就不重排
  lastCloudSize = box ? `${box.clientWidth}x${box.clientHeight}` : '';
}

function renderSources(sources) {
  const box = $('#sources-rows');
  box.innerHTML = '';
  if (!sources.length) {
    box.appendChild(el('div', 'empty', '暂无数据'));
    return;
  }
  sources.forEach((src) => {
    const row = el('div', 'row');
    row.appendChild(el('span', 'row-rank', ''));
    const main = el('div', 'row-main');
    // 同任务监控：数据源统一显示英文源名（与侧栏下拉、榜单平台标签一致）
    main.appendChild(el('span', 'row-title', src.source || src.label));
    const bits = [];
    if (src.n) bits.push(`${src.n} 条`);
    if (src.avg_heat !== null && src.avg_heat !== undefined) bits.push(`均热 ${Math.round(Number(src.avg_heat))}`);
    if (src.age_minutes !== null && src.age_minutes !== undefined) bits.push(`${Math.round(Number(src.age_minutes))} 分钟前`);
    main.appendChild(el('div', 'row-meta', bits.join(' ｜ ')));
    row.appendChild(main);
    box.appendChild(row);
  });
}

// ---------------------------------------------------------------------------
// 事件追踪
// ---------------------------------------------------------------------------
function eventsHours() {
  return Number($('#events-hours').value || 24);
}

function eventsLimit() {
  const value = Number($('#events-limit').value || 50);
  return value > 0 ? value : 0;   // 0 = 全部
}

// ---- 大模型输出渲染：与 origin 的 render_llm_text 一致（逐行 + 绿色时间行） ----
const TIME_CORE =
  '(?:补充[:：]?' +
  '|\\d{1,2}:\\d{2}(?::\\d{2})?' +
  '|(?:\\d{4}[-/.年])?\\d{1,2}[-/.月]\\d{1,2}[日号]?' +
  '(?:[ T]*(?:约?\\s*\\d{1,2}:\\d{2}' +
  '|凌晨|清晨|早上|上午|中午|午后|下午|傍晚|晚间|晚上|夜里|深夜))?)';
const LLM_TIME_LINE = new RegExp(`^${TIME_CORE}$`);
const LLM_TIME_PREFIX = new RegExp(`^(${TIME_CORE})[\\s，,：:、·—–\\-｜|]+(?=\\S)`);
const TIME_STRICT = new RegExp(
  '^(?:补充[:：]?|\\d{1,2}:\\d{2}(?::\\d{2})?' +
  '|(?:\\d{4}[-/.年])?\\d{1,2}[-/.月]\\d{1,2}[日号]?(?:[ T]*\\d{1,2}:\\d{2})?)$');

function escapeHtml(text) {
  return String(text || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function stripEstimate(line) {
  let text = String(line || '').replace(/^\s*[（(]\s*约\s*[)）]\s*/, '').trim();
  if (!text.includes('约')) return text;
  const candidate = text.replace(/\s*约\s*/g, ' ').trim();
  return TIME_STRICT.test(candidate) ? candidate : text;
}

function llmHtml(text) {
  const lines = String(text || '').split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  if (!lines.length) return '';
  const blocks = [];
  let emitted = 0;
  const div = (kind, inner) => `<div class="q-llm-${kind}">${escapeHtml(inner)}</div>`;
  lines.forEach((raw) => {
    const line = stripEstimate(raw);
    if (!line) return;
    // 焦点行：「讨论焦点」是现行文案，「舆论焦点」是旧存档兼容
    if (line.startsWith('讨论焦点') || line.startsWith('舆论焦点')) { blocks.push(div('focus', line)); emitted += 1; return; }
    if (LLM_TIME_LINE.test(line)) { blocks.push(div('time', line)); emitted += 1; return; }
    const match = LLM_TIME_PREFIX.exec(line);
    if (match) {
      blocks.push(div('time', stripEstimate(match[1])));
      const rest = stripEstimate(line.slice(match[0].length).trim());
      if (rest) blocks.push(div('body', rest));
      emitted += 2;
      return;
    }
    blocks.push(div(emitted === 0 ? 'head' : 'body', line));
    emitted += 1;
  });
  return blocks.length ? `<div class="q-llm">${blocks.join('')}</div>` : '';
}

function renderLlmInto(containerId, text, emptyText) {
  const node = document.getElementById(containerId);
  if (!node) return;
  const html = llmHtml(text);
  if (html) {
    node.className = '';
    node.innerHTML = html;
  } else {
    // 纯文字提示（空态 / 失败原因）统一放到框内「水平居中、纵向 40%」
    node.className = 'llm-slot llm-center';
    node.textContent = emptyText || '暂无';
  }
}

// 框体提示（空态 / 正在生成）：用 llm-center 标记，CSS 据此把它放到框内「水平居中、纵向 40%」的位置
const LLM_EMPTY_TEXT = '暂无分析报告，请点击右上角「分析事件」生成';

function renderLlmEmpty(containerId, emptyText) {
  const node = document.getElementById(containerId);
  if (!node) return;
  node.className = 'llm-slot llm-center';
  node.textContent = emptyText || LLM_EMPTY_TEXT;
}

// 「重新生成」只有在已经有分析内容时才可用：无数据 / 生成中一律置灰并禁用点击
// 分析按钮的文案跟着「框里有没有分析内容」走：
// 没内容 → 分析事件；已有分析 → 重新生成分析（点击时自动带 force，忽略缓存）
function syncRegenAvailability() {
  [['llm-box', 'analyze-btn'], ['custom-summary', 'custom-analyze-btn']].forEach(([boxId, buttonId]) => {
    const box = document.getElementById(boxId);
    const button = document.getElementById(buttonId);
    if (!box || !button) return;
    const hasContent = !!box.querySelector('.q-llm');
    if (!button.disabled) button.textContent = hasContent ? '重新生成分析' : '分析事件';
  });
}

// 分析框的内容随时会变（空态 / 生成中 / 生成完 / 失败），用 MutationObserver 统一兜住
function initRegenAvailability() {
  ['llm-box', 'custom-summary'].forEach((id) => {
    const box = document.getElementById(id);
    if (!box || typeof MutationObserver === 'undefined') return;
    new MutationObserver(() => syncRegenAvailability()).observe(box, {
      childList: true, subtree: true, characterData: true, attributes: true,
    });
  });
  syncRegenAvailability();
}

async function loadEvents() {
  const box = $('#events-rows');
  // 不要在加载期间清空列表：已有内容就原地保留，首次进入用等高骨架屏占位，
  // 这样"加载前/加载后"的布局完全一致（不会先塌成一行字再撑开）
  if (!events.length) renderListSkeleton(box);
  renderMetricsPlaceholder('metrics-events', ['事件', '有衍生进展', '跨平台事件', '已全部退榜']);
  flashStatus('connecting', '正在加载事件…');
  const hours = eventsHours();
  const dynamic = $('#events-dynamic').value === '1' ? 1 : 0;
  // 列表条数选「全部」时向服务端要全量（limit=0 → 服务端上限），否则默认 400 条就够
  const extra = eventsLimit() === 0 ? '&limit=0' : '';
  try {
    const data = await window.netana.get(`/api/events?hours=${hours}&dynamic=${dynamic}${extra}`);
    events = (data && data.events) || [];
    const stats = (data && data.stats) || {};
    // 统计数按全量算（窗口拉长时事件可能上万），列表只拿到服务端允许的条数 → 计数用 stats.total
    eventsTotal = Number(stats.total) || events.length;
    renderMetrics('metrics-events', [
      { label: '事件', value: stats.total ?? 0 },
      { label: '有衍生进展', value: stats.with_progress ?? 0 },
      { label: '跨平台事件', value: stats.multi_source ?? 0 },
      { label: '已全部退榜', value: stats.gone ?? 0 },
    ]);
    renderEventsList();

    // 追踪跳转：本地成员表 → 服务端反查 → 标题兜底（见 resolveEventKey）
    let focusMissed = '';
    if (pendingFocus) {
      const focus = pendingFocus;
      const focusTitle = pendingFocusTitle;
      pendingFocus = '';
      pendingFocusTitle = '';
      eventsQuery = '';
      const searchInput = $('#events-search');
      if (searchInput) searchInput.value = '';
      flashStatus('connecting', '正在定位事件…');
      const targetKey = await resolveEventKey(focus, focusTitle, hours);
      if (targetKey) {
        eventsRevealAll = true;      // 临时展示全部事件，确保目标行一定被渲染出来
        const targetApplied = await loadEventDetail(targetKey);
        if (!targetApplied) return;
        // 目标事件可能不在全局事件列里（冷源话题被话题上限截断）：补一条列表项再居中
        if (!events.some((event) => event.key === targetKey)
            && currentEvent && currentEvent.key === targetKey) {
          events.unshift({
            key: targetKey,
            title: currentEvent.title || '',
            sources: currentEvent.sources || [],
            source_count: currentEvent.source_count || 0,
            member_count: currentEvent.member_count || 0,
            phase: currentEvent.phase || '',
            first_ts: currentEvent.first_ts,
            last_ts: currentEvent.last_ts,
            progression_count: currentEvent.progression_count || 0,
            milestone_count: currentEvent.milestone_count || 0,
            gone: currentEvent.gone,
            member_keys: [],
          });
        }
        renderEventsList();
        centerEventRow(targetKey);
        flashStatus('live', '已定位到事件');
        return;
      }
      // 没找到：列表照常加载，最后把原因钉在列表顶部（状态栏一闪而过，用户会以为点了没反应）
      focusMissed = focusTitle || '这个热点';
      eventsRevealAll = true;
    }

    if (events.length) {
      const keep = events.find((e) => e.key === currentEventKey) || events[0];
      const keepApplied = await loadEventDetail(keep.key);
      renderEventsList();
      if (keepApplied) centerEventRow(keep.key);
    }
    flashStatus('live', `事件已加载 · ${events.length} 个`);

    if (focusMissed) {
      const listBox = $('#events-rows');
      if (listBox) {
        listBox.prepend(el('div', 'empty focus-miss',
          `没有找到「${focusMissed}」对应的事件：它可能刚退榜，或还没被聚成事件。下面是当前时间窗内的全部事件。`));
        refreshEventVirtualOffset();
      }
      flashStatus('error', '该热点没有对应的事件');
    }
  } catch (err) {
    box.innerHTML = '';
    box.appendChild(el('div', 'empty', `加载失败：${humanError(err)}`));
    flashStatus('error', `事件加载失败：${humanError(err)}`);
  }
}

function resetEventVirtual() {
  eventVirtual.shown = [];
  eventVirtual.indexByKey = new Map();
  eventVirtual.offsetTop = 0;
  eventVirtual.vlist = null;
  eventVirtual.win = null;
  eventVirtual.start = -1;
  eventVirtual.end = -1;
  if (eventVirtual.raf) {
    window.cancelAnimationFrame(eventVirtual.raf);
    eventVirtual.raf = 0;
  }
}

function eventRowNode(event, index) {
  const row = el('div', `row event-row-item${event.key === currentEventKey ? ' selected' : ''}`);
  row.dataset.key = event.key;
  row.appendChild(el('span', 'row-rank', String(index + 1).padStart(2, '0')));
  const main = el('div', 'row-main');
  main.appendChild(el('span', 'row-title', event.title || ''));
  // 节点数 = 时间线里的事件个数（服务端按去重后的标题计）；
  // 排名变动是这些节点的属性，单独列出，不重复计入节点数
  const bits = [`${event.member_count} 个节点`, `${event.source_count} 平台`, event.phase || ''];
  if (event.milestone_count) bits.push(`${event.milestone_count} 次排名变动`);
  main.appendChild(el('div', 'row-meta', bits.filter(Boolean).join(' ｜ ')));
  row.appendChild(main);
  row.addEventListener('click', async () => {
    const applied = await loadEventDetail(event.key);
    if (!applied) return;        // 已经被后来点击的事件取代，别再回写旧选中项
    updateEventRowSelection(event.key);
    centerEventRow(event.key);   // 选中事件滚动到列表居中
  });
  return row;
}

function updateEventRowSelection(key) {
  const box = $('#events-rows');
  if (!box) return;
  box.querySelectorAll('.event-row-item').forEach((row) => {
    row.classList.toggle('selected', row.dataset.key === key);
  });
}

function renderEventVirtualWindow(force = false) {
  const box = $('#events-rows');
  const st = eventVirtual;
  if (!box || !st.vlist || !st.vlist.isConnected || !st.win || !st.shown.length) return;
  if (force) {
    st.start = -1;
    st.end = -1;
  }
  const top = Math.max(0, box.scrollTop - st.offsetTop);
  const viewport = box.clientHeight || EVENT_ROW_HEIGHT;
  const start = Math.max(0, Math.floor(top / EVENT_ROW_HEIGHT) - EVENT_ROW_BUFFER);
  const end = Math.min(
    st.shown.length,
    Math.ceil((top + viewport) / EVENT_ROW_HEIGHT) + EVENT_ROW_BUFFER,
  );
  if (!force && start === st.start && end === st.end) return;
  st.start = start;
  st.end = end;
  st.win.style.transform = `translateY(${start * EVENT_ROW_HEIGHT}px)`;
  const fragment = document.createDocumentFragment();
  for (let index = start; index < end; index += 1) {
    fragment.appendChild(eventRowNode(st.shown[index], index));
  }
  st.win.replaceChildren(fragment);
}

function scheduleEventVirtualRender() {
  if (eventVirtual.raf) return;
  eventVirtual.raf = window.requestAnimationFrame(() => {
    eventVirtual.raf = 0;
    renderEventVirtualWindow();
  });
}

function refreshEventVirtualOffset() {
  const box = $('#events-rows');
  const st = eventVirtual;
  if (!box || !st.vlist || !st.vlist.isConnected) return;
  const boxRect = box.getBoundingClientRect();
  const listRect = st.vlist.getBoundingClientRect();
  st.offsetTop = listRect.top - boxRect.top + box.scrollTop;
  renderEventVirtualWindow(true);
}

function renderEventsList() {
  const box = $('#events-rows');
  box.innerHTML = '';
  resetEventVirtual();
  if (!events.length) {
    box.appendChild(el('div', 'empty', '当前时间窗里没有可追踪的事件'));
    return;
  }
  // 搜索过滤：按标题匹配（不区分大小写）
  const q = eventsQuery.trim().toLowerCase();
  const matched = q
    ? events.filter((event) => String(event.title || '').toLowerCase().includes(q))
    : events;
  if (!matched.length) {
    box.appendChild(el('div', 'empty', '没有匹配的事件'));
    return;
  }
  // 定位到某事件时临时展示全部（绕开「列表条数」截断），保证目标行一定存在；
  // 用户显式改动时间窗 / 动态过滤 / 列表条数后会自动恢复按条数截断
  const limit = eventsRevealAll ? 0 : eventsLimit();
  const shown = limit > 0 ? matched.slice(0, limit) : matched;
  box.scrollTop = 0;
  const vlist = el('div', 'events-vlist');
  vlist.style.height = `${shown.length * EVENT_ROW_HEIGHT}px`;
  const win = el('div', 'events-vlist-window');
  vlist.appendChild(win);
  box.appendChild(vlist);
  eventVirtual.shown = shown;
  eventVirtual.indexByKey = new Map(shown.map((event, index) => [event.key, index]));
  eventVirtual.vlist = vlist;
  eventVirtual.win = win;
  const boxRect = box.getBoundingClientRect();
  const listRect = vlist.getBoundingClientRect();
  eventVirtual.offsetTop = listRect.top - boxRect.top + box.scrollTop;
  renderEventVirtualWindow(true);
}

// 把事件列表滚动到使指定事件居中（点击选中 / 从看板追踪跳转都走这里）
function centerEventRow(key) {
  const box = $('#events-rows');
  if (!box || !key) return;
  const st = eventVirtual;
  if (!st.shown.length || !st.indexByKey.has(key)) return;
  const index = st.indexByKey.get(key);
  const target = Math.max(
    0,
    st.offsetTop + index * EVENT_ROW_HEIGHT + EVENT_ROW_HEIGHT / 2 - box.clientHeight / 2,
  );
  // 平滑滚动到居中位置（不支持 smooth 的环境退回瞬时滚动）
  if (typeof box.scrollTo === 'function') {
    box.scrollTo({ top: target, behavior: 'smooth' });
  } else {
    box.scrollTop = target;
  }
  const flash = () => {
    const row = Array.from(box.querySelectorAll('.event-row-item'))
      .find((node) => node.dataset.key === key);
    if (!row) return false;
    // 目标行闪一下，让用户一眼看到被定位的那条
    row.classList.remove('flash-target');
    void row.offsetWidth;                 // 重启动画
    row.classList.add('flash-target');
    setTimeout(() => {
      if (row.isConnected) row.classList.remove('flash-target');
    }, 1600);
    return true;
  };
  if (flash()) return;
  // 目标行可能还在虚拟窗口外，等平滑滚动把它送进视口后再闪
  let attempts = 0;
  const tick = () => {
    if (flash()) return;
    attempts += 1;
    if (attempts <= 120) window.requestAnimationFrame(tick);
  };
  window.requestAnimationFrame(tick);
}

// ---- 查相似事件抽屉 ----
// 标题固定是「查相似事件」：不管是事件追踪还是自定义事件进来的，都不再改标题
function showSimilarModal(mode) {
  $('#similar-modal-title').textContent = '查相似事件';
  $('#similar-actions-event').style.display = mode === 'event' ? '' : 'none';
  $('#similar-actions-custom').style.display = mode === 'custom' ? '' : 'none';
  // 「合并为自定义事件」并进了「其他事件」那一行，自定义事件模式要单独藏起来
  $('#merge-btn').style.display = mode === 'event' ? '' : 'none';
  const mask = $('#similar-drawer-mask');
  const drawer = $('#similar-modal');
  if (!mask || !drawer) return;
  mask.hidden = false;
  drawer.setAttribute('aria-hidden', 'false');
  // 同步：先摘掉 .open 触发回流，再挂上 → transition 一定从初始位移开始
  mask.classList.remove('open');
  drawer.classList.remove('open');
  void drawer.offsetWidth;
  mask.classList.add('open');
  drawer.classList.add('open');
}

function closeSimilarModal() {
  const mask = $('#similar-drawer-mask');
  const drawer = $('#similar-modal');
  if (!mask || !drawer) return;
  mask.classList.remove('open');
  drawer.classList.remove('open');
  drawer.setAttribute('aria-hidden', 'true');
  window.setTimeout(() => { mask.hidden = true; }, 300);
}

// 合并弹窗两阶段切换：选择阶段（勾选事件）↔ 编辑阶段（时间线逐节点增删）
function showMergePick() {
  const edit = $('#similar-edit');
  const pick = $('#similar-pick');
  if (edit) edit.style.display = 'none';
  if (pick) pick.style.display = '';
  mergedNodes = [];
  mergeAction = null;
}

function showMergeEdit() {
  const edit = $('#similar-edit');
  const pick = $('#similar-pick');
  if (pick) pick.style.display = 'none';
  if (edit) edit.style.display = '';
}

function renderMergedTimeline() {
  const box = $('#merged-timeline');
  box.innerHTML = '';
  if (!mergedNodes.length) {
    box.appendChild(el('div', 'empty', '没有可合并的节点'));
    $('#merged-meta').textContent = '';
    return;
  }
  mergedNodes.forEach((node, index) => {
    const item = el('div', node.deleted ? 'tl-item deleted' : 'tl-item');
    item.appendChild(el('div', 'tl-meta', [fmtTime(node.time), (node.sources || []).join(' · ')]
      .filter(Boolean).join(' ｜ ')));
    const title = el('a', 'tl-title', node.title || '');
    if (safeHref(node.url)) {
      title.href = safeHref(node.url);
      title.target = '_blank';
      title.rel = 'noopener noreferrer';
    }
    item.appendChild(title);
    const toggle = el('span', node.deleted ? 'tl-act restore' : 'tl-act', node.deleted ? '↺' : '×');
    toggle.title = node.deleted ? '恢复这个节点' : '从合并时间线里移除这个节点';
    toggle.addEventListener('click', () => {
      mergedNodes[index].deleted = !mergedNodes[index].deleted;
      renderMergedTimeline();
    });
    item.appendChild(toggle);
    box.appendChild(item);
  });
  const active = mergedNodes.filter((n) => !n.deleted).length;
  const removed = mergedNodes.length - active;
  $('#merged-meta').textContent = removed > 0
    ? `共 ${mergedNodes.length} 个节点 · 已删除 ${removed} 个`
    : `共 ${mergedNodes.length} 个节点`;
}

async function loadEventDetail(key) {
  if (!key) return false;
  const requestSeq = ++eventDetailRequestSeq;
  currentEventKey = key;
  // 切换事件时收起弹窗
  closeSimilarModal();
  showMergePick();
  similarCandidates = [];
  manualEvents = [];
  // 与看板一致：不显示「加载中」字样，保留旧内容直到新数据到达再原地替换
  const hours = eventsHours();
  try {
    const event = await window.netana.get(
      `/api/event?key=${encodeURIComponent(key)}&hours=${hours}`);
    // 连续点事件时，慢请求不能覆盖后点的事件：否则曲线会先闪到旧事件再跳回来。
    if (requestSeq !== eventDetailRequestSeq || currentEventKey !== key) return false;
    currentEvent = event;
    $('#event-title').textContent = event.title || '事件详情';
    // 元信息分两行：统计 + 阶段一行，起止时间单独一行
    // （否则时间会拖在「回落 / 已退榜」后面，一眼看不出是时间段）
    const metaBits = [`${event.member_count} 个节点`, `${event.source_count} 平台`,
      event.milestone_count ? `${event.milestone_count} 次排名变动` : '',
      event.phase || ''].filter(Boolean);
    const metaTimes = [event.first_ts, event.last_ts].filter(Boolean).join(' → ');
    const metaBox = $('#event-meta');
    metaBox.textContent = '';
    metaBox.appendChild(document.createTextNode(metaBits.join(' ｜ ')));
    if (metaTimes) {
      metaBox.appendChild(document.createElement('br'));
      metaBox.appendChild(document.createTextNode(metaTimes));
    }

    lineChart('chart-event-heat', (event.heat || []).map((p) => [p.ts, (Number(p.rel) || 0) * 100]));
    renderTimeline($('#event-timeline'), event.progress || []);
    await loadEventSummary(key, requestSeq);
    return requestSeq === eventDetailRequestSeq && currentEventKey === key;
  } catch (err) {
    if (requestSeq !== eventDetailRequestSeq || currentEventKey !== key) return false;
    $('#event-meta').textContent = `加载失败：${humanError(err)}`;
    return true;
  }
}

function renderTimeline(container, progress) {
  container.innerHTML = '';
  if (!progress.length) {
    container.appendChild(el('div', 'empty', '没有可展示的时间线节点'));
    return;
  }
  progress.slice(0, 40).forEach((step) => {
    const item = el('div', step.is_milestone ? 'tl-item milestone' : 'tl-item');
    item.appendChild(el('div', 'tl-meta', [fmtTime(step.ts),
      (step.sources || []).join(' · '), step.kind || ''].filter(Boolean).join(' ｜ ')));
    const title = el('a', 'tl-title', step.title || '');
    if (safeHref(step.url)) {
      title.href = safeHref(step.url);
      title.target = '_blank';
      title.rel = 'noopener noreferrer';
    }
    item.appendChild(title);
    container.appendChild(item);
  });
}

async function loadEventSummary(key, requestSeq) {
  const seq = requestSeq === undefined ? eventDetailRequestSeq : requestSeq;
  try {
    // 事件简报存本地（settings/简报都由桌面端管理，服务器不再保存）
    const cached = await window.netana.summary.get(key);
    if (seq !== eventDetailRequestSeq || currentEventKey !== key) return;
    if (cached && cached.summary) {
      const node = $('#llm-box');
      node.className = '';
      node.innerHTML = llmHtml(cached.summary);
    } else {
      renderLlmEmpty('llm-box');
    }
  } catch (_err) {
    if (seq !== eventDetailRequestSeq || currentEventKey !== key) return;
    renderLlmEmpty('llm-box');
  } finally {
    // 只复位当前事件；慢请求回来时别干扰后来切换的事件
    if (seq === eventDetailRequestSeq && currentEventKey === key) {
      // 切换事件时把上一个事件遗留的「分析中…」按钮状态复位
      const button = $('#analyze-btn');
      if (button) button.disabled = false;
      syncRegenAvailability();
    }
  }
}

async function analyzeCurrentEvent() {
  if (!currentEventKey) return;
  // 分析是慢请求：记住发起时的 key，回来时如果用户已经切到别的事件，
  // 就不能再往当前面板写内容、也不能把按钮留在「分析中…」
  const startedKey = currentEventKey;
  const button = $('#analyze-btn');
  const node = $('#llm-box');
  // 已经有分析内容时不要清空重绘：只在按钮和状态栏提示进度，
  // 否则旧内容会被「正在生成…」顶掉，看起来像闪了一下
  const hasContent = !!node.querySelector('.q-llm');
  // 已有分析 → 直接按「重新生成」处理（忽略缓存）；首次生成才用缓存
  const force = hasContent;
  button.disabled = true;
  button.textContent = '分析中…';
  flashStatus('connecting', force ? '正在重新生成分析…' : '正在生成分析…');
  if (!hasContent) {
    node.className = 'llm-slot llm-center';
    node.textContent = force ? '正在重新生成分析…' : '正在生成分析…';
  }
  const stale = () => currentEventKey !== startedKey;
  try {
    const result = await window.netana.analyze(startedKey, force);
    if (stale()) return;                 // 已切到别的事件：丢弃这次结果
    if (result && result.ok) {
      node.className = '';
      node.innerHTML = llmHtml(result.text);
    } else {
      renderLlmInto('llm-box', '', `分析失败：${(result && result.error) || '未知错误'}`);
    }
  } catch (err) {
    if (stale()) return;
    renderLlmInto('llm-box', '', `分析失败：${err && err.message}`);
  } finally {
    if (!stale()) {                      // 只有还停在同一个事件上才复位按钮
      button.disabled = false;
      syncRegenAvailability();           // 按最终内容决定是「分析事件」还是「重新生成分析」
    }
  }
}

// ---------------------------------------------------------------------------
// 查相似事件 + 整合为自定义事件
// ---------------------------------------------------------------------------
function eventMemberNodes(event) {
  return ((event && event.members) || []).map((m) => ({
    id: `${m.title || ''}|${m.first_ts || ''}`,
    time: String(m.first_ts || ''),
    title: String(m.title || ''),
    sources: (m.sources && m.sources.length) ? m.sources : (m.source ? [m.source] : []),
    url: String(m.url || ''),
  })).filter((n) => n.title);
}

// 收集合并节点：当前事件/自定义事件 + 勾选的相似事件 + 手动勾选的其他事件
async function collectMergeNodes(mode) {
  const nodes = mode === 'event' ? eventMemberNodes(currentEvent).slice() : [];
  const candidates = mode === 'custom' ? customSimilarCandidates : similarCandidates;
  const prefix = mode === 'custom' ? 'csim-' : 'sim-';
  candidates.forEach((cand, index) => {
    const box = document.getElementById(`${prefix}${index}`);
    if (box && box.checked) nodes.push(...(cand.nodes || []));
  });
  // 手动选择的其他事件：搜索加入的每个事件拉详情拿成员话题再转成节点
  for (const evt of manualSelected) {
    try {
      const detail = await window.netana.get(
        `/api/event?key=${encodeURIComponent(evt.key)}&hours=${eventsHours()}`);
      nodes.push(...eventMemberNodes(detail));
    } catch (_err) { /* 单个事件失败不影响整体 */ }
  }
  const seen = new Set();
  return nodes.filter((n) => {
    const key = `${n.title}|${n.url}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

async function openSimilar() {
  if (!currentEventKey) return;
  const hours = eventsHours();
  // 抽屉里的操作不改左下角状态栏：数据全部就绪后一次性改 DOM、最后才开抽屉
  try {
    const data = await window.netana.get(
      `/api/similar?key=${encodeURIComponent(currentEventKey)}&hours=${hours}&top=5`);
    similarCandidates = (data && data.candidates) || [];
    await loadManualEvents('event');
    await fillAppendSelect();
    showMergePick();
    renderMergeCandidates();
    showSimilarModal('event');
  } catch (err) {
    flashStatus('error', `查相似失败：${err && err.message}`);
  }
}

function renderMergeCandidates() {
  const box = $('#similar-modal-candidates');
  box.innerHTML = '';
  $('#similar-modal-meta').textContent = similarCandidates.length ? `${similarCandidates.length} 个相似事件` : '';
  if (!similarCandidates.length) {
    box.appendChild(el('div', 'empty', '没有找到相似事件'));
    return;
  }
  similarCandidates.forEach((cand, index) => {
    const row = el('label', 'row');
    row.style.cursor = 'pointer';
    const check = el('input', null, '');
    check.type = 'checkbox';
    check.id = `sim-${index}`;
    check.style.marginTop = '2px';
    row.appendChild(check);
    const main = el('div', 'row-main');
    main.appendChild(el('span', 'row-title', cand.title || ''));
    const bits = [`相似度 ${Math.round((Number(cand.score) || 0) * 100)}%`];
    if (cand.nodes && cand.nodes.length) bits.push(`${cand.nodes.length} 个节点`);
    main.appendChild(el('div', 'row-meta', bits.join(' ｜ ')));
    row.appendChild(main);
    box.appendChild(row);
  });
}

// 手动选择其他事件：下拉搜索框（输入关键词筛选，点击加入已选）
// 先取数据、再动 DOM：查找相似事件的过程中，界面上除了左下角状态文字不该有别的变化
async function loadManualEvents(mode) {
  let list = [];
  try {
    const data = await window.netana.get(
      `/api/events?hours=${eventsHours()}&dynamic=0`);
    list = ((data && data.events) || []).filter((evt) => {
      if (mode === 'event' && evt.key === currentEventKey) return false;
      const similar = mode === 'custom' ? customSimilarCandidates : similarCandidates;
      return !similar.some((cand) => cand.id && cand.id === evt.key);
    });
  } catch (_err) {
    list = [];
  }
  manualEvents = list;
  manualSelected = [];
  renderManualChips();
  const dropdown = $('#manual-dropdown');
  if (dropdown) dropdown.style.display = 'none';
  const search = $('#manual-search');
  if (search) search.value = '';
  renderManualDropdown('');
}

function renderManualChips() {
  const box = $('#manual-chips');
  if (!box) return;
  box.innerHTML = '';
  manualSelected.forEach((evt) => {
    const chip = el('span', 'chip', evt.title || '');
    chip.title = evt.title || '';
    const del = el('span', 'chip-del', '×');
    del.title = '移除';
    del.addEventListener('click', (event) => {
      event.stopPropagation();
      manualSelected = manualSelected.filter((item) => item.key !== evt.key);
      renderManualChips();
    });
    chip.appendChild(del);
    box.appendChild(chip);
  });
}

function renderManualDropdown(query) {
  const box = $('#manual-dropdown');
  if (!box) return;
  const q = String(query || '').trim().toLowerCase();
  const pool = manualEvents.filter((evt) => {
    if (manualSelected.some((item) => item.key === evt.key)) return false;
    if (!q) return true;
    return String(evt.title || '').toLowerCase().includes(q);
  });
  box.innerHTML = '';
  if (!pool.length) {
    const hint = manualSelected.length === manualEvents.length
      ? '全部已选中' : '没有匹配的事件';
    box.appendChild(el('div', 'empty', q ? '没有匹配的事件' : hint));
    return;
  }
  pool.slice(0, 30).forEach((evt) => {
    const row = el('div', 'pick-row');
    row.appendChild(el('span', 'row-title', evt.title || ''));
    const bits = [`${evt.member_count} 条话题`, `${evt.source_count} 平台`, evt.phase || ''];
    row.appendChild(el('div', 'row-meta', bits.filter(Boolean).join(' ｜ ')));
    row.addEventListener('click', () => addManualEvent(evt));
    box.appendChild(row);
  });
}

function addManualEvent(evt) {
  if (manualSelected.some((item) => item.key === evt.key)) return;
  manualSelected.push(evt);
  renderManualChips();
  const input = $('#manual-search');
  input.value = '';
  renderManualDropdown('');
  const dropdown = $('#manual-dropdown');
  if (dropdown) dropdown.style.display = 'none';
}

async function fillAppendSelect() {
  const select = $('#append-select');
  select.innerHTML = '';
  try {
    const data = await window.netana.custom.list();
    const list = (data && data.events) || [];
    if (!list.length) {
      const opt = el('option', null, '（暂无自定义事件）');
      opt.value = '';
      select.appendChild(opt);
      return;
    }
    list.forEach((item) => {
      const opt = el('option', null, item.title || item.custom_id);
      opt.value = item.custom_id;
      select.appendChild(opt);
    });
  } catch (_err) {
    const opt = el('option', null, '（加载失败）');
    opt.value = '';
    select.appendChild(opt);
  } finally {
    // 选项是动态填的，填完要同步到自绘下拉
    initDropdown('append-select');
    refreshDropdown('append-select');
  }
}

// 合并/追加第一步：把勾选的事件打平成时间线，进入编辑阶段（可逐节点删除/恢复）
async function startMergeEdit(action) {
  if (action.type !== 'create' && !action.targetId) {
    flashStatus('error', '没有可追加的自定义事件');
    return;
  }
  const mode = action.type === 'custom-append' ? 'custom' : 'event';
  try {
    const nodes = await collectMergeNodes(mode);
    if (!nodes.length) { flashStatus('error', '没有可合并的节点'); return; }
    mergedNodes = nodes.map((node) => ({ ...node, deleted: false }));
    mergeAction = action;
    const baseTitle = action.type === 'create'
      ? ((currentEvent && currentEvent.title) || '')
      : (action.title || '');
    $('#merge-title').value = baseTitle;
    $('#merge-confirm-btn').textContent = action.type === 'create' ? '确认生成' : '确认追加';
    showMergeEdit();
    renderMergedTimeline();
  } catch (err) {
    flashStatus('error', `整理时间线失败：${err && err.message}`);
  }
}

// 合并/追加第二步：只提交未删除的节点
async function confirmMerge() {
  if (!mergedNodes.length) return;
  if (!mergeAction) return;
  const nodes = mergedNodes
    .filter((node) => !node.deleted)
    .map((node) => ({
      id: node.id, time: node.time, title: node.title,
      sources: node.sources, url: node.url,
    }));
  if (!nodes.length) { flashStatus('error', '至少要保留 1 个节点才能生成'); return; }
  const title = String($('#merge-title').value || '').trim()
    || (currentEvent && currentEvent.title) || '未命名事件';
  const button = $('#merge-confirm-btn');
  button.disabled = true;
  try {
    if (mergeAction.type === 'create') {
      const result = await window.netana.custom.create({ title, nodes });
      currentCustomId = result.custom_id;
      closeSimilarModal();
      switchPage('custom');
    } else {
      await window.netana.custom.append({ custom_id: mergeAction.targetId, nodes });
      currentCustomId = mergeAction.targetId;
      closeSimilarModal();
      switchPage('custom');
    }
  } catch (err) {
    flashStatus('error', `提交失败：${err && err.message}`);
  } finally {
    button.disabled = false;
  }
}

// ---------------------------------------------------------------------------
// 自定义事件（布局与事件追踪一致：左列表 / 右详情+时间线 / 最下大模型简报）
// ---------------------------------------------------------------------------
let customList = [];
let customQuery = '';                 // 自定义事件列表搜索关键词
let customSimilarCandidates = [];
let customEditMode = false;          // 自定义事件详情：是否处于「编辑时间线」模式
let currentCustomEvent = null;       // 当前自定义事件详情缓存（编辑时就地增删节点）
let customPlaceholderActive = false; // 当前是否正在显示「没有自定义事件」的功能说明占位

// 没有任何真实自定义事件时显示的说明占位。它只在界面上存在，不写入 custom-events.json，
// 因此不会被追加到事件、查相似、编辑抽屉或大模型分析流程里。
const CUSTOM_PLACEHOLDER_EVENT = {
  title: '自定义事件能做什么？',
  timeline: [
    {
      time: '',
      sources: ['使用说明'],
      title: '创建：在「事件追踪」里打开一条事件，点「查相似事件」，选择要合并的事件后点「合并」，再点「确认生成」即可生成自定义事件。',
    },
    {
      time: '',
      sources: ['使用说明'],
      title: '补充：还可以在「其他事件」里搜索并勾选更多事件一起合并；已有自定义事件可通过「追加到当前事件」继续补充。',
    },
    {
      time: '',
      sources: ['使用说明'],
      title: '编辑：点右上角「编辑时间线」，添加、删除或恢复节点，并修改时间、标题、链接和来源。',
    },
    {
      time: '',
      sources: ['使用说明'],
      title: '查看与简报：保存后查看时间线、热度走势和相似事件；需要时点「分析事件」生成大模型简报。',
    },
  ],
};
// 占位分析沿用真实简报的视觉结构：标题、绿色阶段标记、正文和底部焦点栏，
// 但内容只介绍功能，不冒充对某个事件的分析结果。
const CUSTOM_PLACEHOLDER_SUMMARY_HTML = [
  '<div class="q-llm">',
  '<div class="q-llm-head">大模型分析能做什么？</div>',
  //'<div class="q-llm-body">对真实的自定义事件，点「分析事件」后，大模型会读取当前时间线，归并事件阶段，再生成一份事件深度简报。</div>',
  '<div class="q-llm-time">2026-12-26 16:45</div>',
  '<div class="q-llm-body">读取时间线：读取当前自定义事件里的时间和标题，并搜索网络内容。</div>',
  '<div class="q-llm-time">2026-12-26 16:46</div>',
  '<div class="q-llm-body">归并阶段：把相近的节点按事件发展归并成几个阶段，同时补充软件内没有显示的内容。</div>',
  '<div class="q-llm-time">2026-12-26 16:47</div>',
  '<div class="q-llm-body">生成简报：概括事件的起因、发酵、关键回应和当前状态，并说明讨论焦点。分析结果会保存在本机，之后可以重新生成。</div>',
  '<div class="q-llm-body"></div>',
  '<div class="q-llm-focus">补充说明：使用前需要先在「设置选项」里配置自己的 API Key</div>',
  '</div>',
].join('');

// 占位事件的热度图用一条平线示意，不伪造真实事件的热度走势。
function customPlaceholderEvent() {
  const now = Date.now();
  return {
    ...CUSTOM_PLACEHOLDER_EVENT,
    heat: [
      { ts: new Date(now - 24 * 60 * 60 * 1000).toISOString(), rel: 0.5 },
      { ts: new Date(now).toISOString(), rel: 0.5 },
    ],
  };
}

function setCustomDetailActionsEnabled(enabled) {
  ['#custom-edit-btn', '#custom-similar-btn', '#custom-analyze-btn'].forEach((selector) => {
    const button = document.querySelector(selector);
    if (button) button.disabled = !enabled;
  });
}

function renderCustomPlaceholderDetail() {
  customEditMode = false;
  customPlaceholderActive = true;
  currentCustomId = '';
  currentCustomEvent = customPlaceholderEvent();
  renderCustomDetail();
  $('#custom-meta').textContent = '功能说明 ｜ 示例';
  const summary = $('#custom-summary');
  if (summary) {
    summary.className = '';
    summary.innerHTML = CUSTOM_PLACEHOLDER_SUMMARY_HTML;
  }
  setCustomDetailActionsEnabled(false);
  const analyzeBtn = $('#custom-analyze-btn');
  if (analyzeBtn) analyzeBtn.textContent = '分析事件';
}

async function loadCustomEvents() {
  const box = $('#custom-rows');
  // 本地数据很快，骨架屏延迟出现：真慢才显示，否则只闪一帧反而更难受
  const cancelSkeleton = !customList.length ? scheduleSkeleton(() => renderListSkeleton(box)) : null;
  try {
    // 自定义事件存在本机（userData/custom-events.json）
    const data = await window.netana.custom.list();
    if (cancelSkeleton) cancelSkeleton();
    customList = (data && data.events) || [];
    if (!customList.length) {
      customEditMode = false;
      currentCustomId = '';
      customPlaceholderActive = true;
      renderCustomList();
      renderCustomPlaceholderDetail();
      return;
    }
    customPlaceholderActive = false;
    renderCustomList();
    const target = customList.find((e) => e.custom_id === currentCustomId) || customList[0];
    await loadCustomDetail(target.custom_id);
  } catch (err) {
    box.innerHTML = '';
    box.appendChild(el('div', 'empty', `加载失败：${err && err.message}`));
  }
}

function renderCustomList() {
  const box = $('#custom-rows');
  box.innerHTML = '';
  // 搜索过滤：按标题匹配（不区分大小写）
  const q = customQuery.trim().toLowerCase();
  if (!customList.length) {
    if (customPlaceholderActive) {
      const row = el('div', 'row event-row-item selected');
      row.appendChild(el('span', 'row-rank', '0'));
      const main = el('div', 'row-main');
      main.appendChild(el('span', 'row-title', CUSTOM_PLACEHOLDER_EVENT.title));
      main.appendChild(el('div', 'row-meta', '功能说明 ｜ 示例'));
      row.appendChild(main);
      row.addEventListener('click', () => renderCustomPlaceholderDetail());
      box.appendChild(row);
      return;
    }
    box.appendChild(el('div', 'empty', q ? '没有匹配的事件' : '还没有保存过自定义事件'));
    return;
  }
  const matched = q
    ? customList.filter((item) => String(item.title || '').toLowerCase().includes(q))
    : customList;
  if (!matched.length) {
    box.appendChild(el('div', 'empty', q ? '没有匹配的事件' : '还没有保存过自定义事件'));
    return;
  }
  matched.forEach((item, index) => {
    const row = el('div', `row event-row-item${item.custom_id === currentCustomId ? ' selected' : ''}`);
    row.appendChild(el('span', 'row-rank', String(index + 1).padStart(2, '0')));
    const main = el('div', 'row-main');
    main.appendChild(el('span', 'row-title', item.title || ''));
    const bits = [`${item.node_count} 个节点`];
    if (item.created_at) bits.push(fmtDateTime(item.created_at));
    main.appendChild(el('div', 'row-meta', bits.join(' ｜ ')));
    row.appendChild(main);
    row.addEventListener('click', () => loadCustomDetail(item.custom_id));
    box.appendChild(row);
  });
}

async function loadCustomDetail(customId, keepEdit) {
  const wasPlaceholder = customPlaceholderActive;
  if (!keepEdit) customEditMode = false;
  customPlaceholderActive = false;
  currentCustomId = customId;
  setCustomDetailActionsEnabled(true);
  renderCustomList();
  // 收起「追加相似事件」抽屉的编辑阶段（抽屉本身由遮罩挡住列表，不需要在这里强制关闭，
  // 否则详情加载稍晚一拍就会把刚打开的抽屉又关掉）
  showMergePick();
  customSimilarCandidates = [];
  manualEvents = [];
  // 已经生成过分析的详情不要先把「暂无分析报告」露出来，否则数据回来时会闪一下：
  // 先清空内容等本地数据（很快），拿到后再一次性渲染
  const summaryBox = $('#custom-summary');
  if (summaryBox && (wasPlaceholder || !summaryBox.querySelector('.q-llm'))) {
    summaryBox.className = '';
    summaryBox.innerHTML = '';
  }
  if (wasPlaceholder) lineChart('chart-custom-heat', []);
  // 切到另一个自定义事件时，把上一个事件遗留的「分析中…」按钮复位
  const analyzeBtn = $('#custom-analyze-btn');
  if (analyzeBtn) analyzeBtn.disabled = false;
  syncRegenAvailability();
  // 与看板一致：不显示「加载中」字样，保留旧内容直到新数据到达再原地替换
  try {
    const data = await window.netana.custom.get(customId);
    currentCustomEvent = (data && data.event) || {};
    // 先用本地数据把详情（含大模型分析）整体画出来，但不动折线图（热度还在算）
    renderCustomDetail({ skipChart: true });
    // 热度走势：把本地时间线临时发给服务端计算（不存储），回来只重画图表
    try {
      const heatData = await window.netana.post('/api/custom_heat', {
        timeline: currentCustomEvent.timeline || [],
      });
      if (currentCustomId !== customId) return;      // 期间切到别的事件了
      currentCustomEvent.heat = (heatData && heatData.heat) || [];
      lineChart('chart-custom-heat', (currentCustomEvent.heat || []).map((p) => [p.ts, (Number(p.rel) || 0) * 100]));
    } catch (_err) {
      currentCustomEvent.heat = [];
      lineChart('chart-custom-heat', []);            // 算不出来才落到「暂无数据」
    }
  } catch (err) {
    renderLlmInto('custom-summary', '', `加载失败：${err && err.message}`);
  }
}

// 渲染自定义事件详情：普通模式只看有效节点；编辑模式可删除/恢复 + 添加节点
// skipChart：热度还没算回来时先不碰折线图，避免「暂无数据」闪一下再变回曲线
function renderCustomDetail(options) {
  const event = currentCustomEvent || {};
  const timeline = $('#custom-timeline');
  const summary = $('#custom-summary');
  const nodes = event.timeline || [];
  const activeNodes = nodes.filter((n) => !n.deleted);
  const deletedCount = nodes.length - activeNodes.length;

  $('#custom-title').textContent = event.title || '事件详情';
  const bits = [`${activeNodes.length} 个节点`];
  if (deletedCount) bits.push(`${deletedCount} 个已删除`);
  if (event.created_at) bits.push(`生成于 ${fmtDateTime(event.created_at)}`);
  $('#custom-meta').textContent = bits.join(' ｜ ');

  $('#custom-edit-bar').style.display = 'none';

  if (!options || !options.skipChart) {
    lineChart('chart-custom-heat', (event.heat || []).map((p) => [p.ts, (Number(p.rel) || 0) * 100]));
  }

  timeline.innerHTML = '';
  sortByTime(activeNodes).forEach((node) => {
    const item = el('div', 'tl-item');
    item.appendChild(el('div', 'tl-meta', [fmtTime(node.time), (node.sources || []).join(' · ')]
      .filter(Boolean).join(' ｜ ')));
    const title = el('a', 'tl-title', node.title || '');
    if (safeHref(node.url)) {
      title.href = safeHref(node.url);
      title.target = '_blank';
      title.rel = 'noopener noreferrer';
    }
    item.appendChild(title);
    timeline.appendChild(item);
  });
  if (!activeNodes.length) timeline.appendChild(el('div', 'empty', '暂无时间线'));

  const summaryHtml = llmHtml(event.summary || '');
  if (summaryHtml) {
    summary.className = '';
    summary.innerHTML = summaryHtml;
  } else {
    summary.className = 'llm-slot llm-center';
    summary.textContent = LLM_EMPTY_TEXT;
  }
}

// 抽屉里的草稿列表：{ title, time, sources, url, deleted, origin }
// 已删除的节点也保留在这里（置灰 + 可恢复），否则删掉就再也找不回来了。
// origin = 'system' 的是采集自动生成的节点，只读；'user' 才是自己添加、可编辑的
let drawerDraft = [];

// 时间线统一按时间升序（没有时间的排最后），卡片和抽屉用同一套
function sortByTime(nodes) {
  return [...nodes].sort((a, b) => String(a.time || '9999').localeCompare(String(b.time || '9999')));
}

// 时间用「框选」而不是手输：一个下拉里同时给出日历 + 小时/分钟两列，
// 选完点「确定」写回 'YYYY-MM-DD HH:mm'，格式永远统一，排序才有意义
function createDateTimePicker(currentValue, disabled, onChange) {
  const wrap = el('div', 'dd dd-pick draft-dt');
  const input = el('input', 'dd-value draft-time');
  input.type = 'text';
  input.readOnly = true;                    // 只读：不允许手输
  input.placeholder = '选择时间';
  if (disabled) input.disabled = true;
  // 必须带上 dd-menu：底色 / 描边 / 投影 / display 都是它给的
  const menu = el('div', 'dd-menu dd-calendar dd-datetime');
  wrap.appendChild(input);
  // 抽屉本体带 transform + overflow: hidden，会裁剪 fixed 定位的下拉，
  // 所以把面板挂到 body 上（fixed 相对视口，positionMenu 的坐标才对得上）
  document.body.appendChild(menu);

  const pad2 = (n) => String(n).padStart(2, '0');
  const fmtDate = (d) => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
  const parsed = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})/.exec(String(currentValue || ''));
  let date = parsed ? `${parsed[1]}-${parsed[2]}-${parsed[3]}` : '';
  let hour = parsed ? Number(parsed[4]) : 0;
  let minute = parsed ? Number(parsed[5]) : 0;
  let view = date ? new Date(`${date}T00:00:00`) : new Date();
  if (Number.isNaN(view.getTime())) view = new Date();

  const text = () => (date ? `${date} ${pad2(hour)}:${pad2(minute)}` : '');
  const sync = () => { input.value = text(); };
  sync();

  function render() {
    const year = view.getFullYear();
    const month = view.getMonth();
    const lead = (new Date(year, month, 1).getDay() + 6) % 7;
    const daysInMonth = new Date(year, month + 1, 0).getDate();
    const prevDays = new Date(year, month, 0).getDate();
    const today = fmtDate(new Date());
    const total = Math.ceil((lead + daysInMonth) / 7) * 7;
    let cells = '';
    for (let i = 0; i < total; i += 1) {
      const dayNum = i - lead + 1;
      let d;
      let other = false;
      if (dayNum < 1) { d = new Date(year, month - 1, prevDays + dayNum); other = true; }
      else if (dayNum > daysInMonth) { d = new Date(year, month + 1, dayNum - daysInMonth); other = true; }
      else { d = new Date(year, month, dayNum); }
      const value = fmtDate(d);
      cells += `<div class="dd-cal-day${other ? ' other' : ''}${value === date ? ' selected' : ''}${value === today ? ' today' : ''}" data-value="${value}">${d.getDate()}</div>`;
    }
    let hours = '';
    for (let h = 0; h < 24; h += 1) {
      hours += `<div class="dd-time-item${h === hour ? ' selected' : ''}" data-h="${h}">${pad2(h)}</div>`;
    }
    let minutes = '';
    for (let m = 0; m < 60; m += 5) {
      minutes += `<div class="dd-time-item${m === minute ? ' selected' : ''}" data-m="${m}">${pad2(m)}</div>`;
    }
    menu.innerHTML = `
      <div class="dd-cal-head">
        <span class="dd-cal-nav" data-nav="-1">‹</span>
        <span class="dd-cal-title">${year} 年 ${month + 1} 月</span>
        <span class="dd-cal-nav" data-nav="1">›</span>
      </div>
      <div class="dd-cal-week"><span>一</span><span>二</span><span>三</span><span>四</span><span>五</span><span>六</span><span>日</span></div>
      <div class="dd-cal-grid">${cells}</div>
      <div class="dd-dt-time">
        <div class="dd-time-col">${hours}</div>
        <div class="dd-time-col">${minutes}</div>
      </div>
      <div class="dd-cal-foot"><span data-act="now">现在</span><span data-act="clear">清空</span><span data-act="ok">确定</span></div>`;

    menu.querySelectorAll('[data-nav]').forEach((btn) => btn.addEventListener('click', (event) => {
      event.stopPropagation();
      view = new Date(year, month + Number(btn.dataset.nav), 1);
      render();
    }));
    menu.querySelectorAll('.dd-cal-day').forEach((cell) => cell.addEventListener('click', (event) => {
      event.stopPropagation();
      date = cell.dataset.value;
      if (!view) view = new Date(`${date}T00:00:00`);
      const next = new Date(`${date}T00:00:00`);
      if (!Number.isNaN(next.getTime())) view = next;
      render();
    }));
    menu.querySelectorAll('[data-h]').forEach((item) => item.addEventListener('click', (event) => {
      event.stopPropagation();
      hour = Number(item.dataset.h);
      render();
    }));
    menu.querySelectorAll('[data-m]').forEach((item) => item.addEventListener('click', (event) => {
      event.stopPropagation();
      minute = Number(item.dataset.m);
      render();
    }));
    menu.querySelectorAll('[data-act]').forEach((btn) => btn.addEventListener('click', (event) => {
      event.stopPropagation();
      if (btn.dataset.act === 'now') {
        const now = new Date();
        date = fmtDate(now);
        hour = now.getHours();
        minute = Math.floor(now.getMinutes() / 5) * 5;
        view = new Date(now.getFullYear(), now.getMonth(), 1);
        render();
        return;
      }
      if (btn.dataset.act === 'clear') {
        date = '';
        sync();
        onChange('');
        close();
        return;
      }
      // 确定：没有选日期就用当前选中月份的第一天兜底
      if (!date) date = fmtDate(new Date(view.getFullYear(), view.getMonth(), 1));
      sync();
      onChange(text());
      close();
    }));
  }

  function open() {
    closeOtherMenus(menu);
    if (disabled) return;
    if (date) {
      const next = new Date(`${date}T00:00:00`);
      if (!Number.isNaN(next.getTime())) view = new Date(next.getFullYear(), next.getMonth(), 1);
    }
    render();
    menu.classList.add('open');
    positionMenu(menu, input, 268);
    input.classList.add('open');
  }

  function close() {
    menu.classList.remove('open');
    input.classList.remove('open');
  }

  input.addEventListener('click', (event) => {
    event.stopPropagation();
    if (disabled) return;
    if (menu.classList.contains('open')) close();
    else open();
  });
  document.addEventListener('click', (event) => {
    // 面板挂在 body 上，点面板内部不算「点外面」
    if (wrap.contains(event.target) || menu.contains(event.target)) return;
    close();
  });
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') close();
  });

  return wrap;
}

function openTimelineDrawer() {
  if (!currentCustomId) return;
  const nodes = (currentCustomEvent && currentCustomEvent.timeline) || [];
  const titleInput = $('#timeline-drawer-title');
  if (titleInput) titleInput.value = (currentCustomEvent && currentCustomEvent.title) || '';
  drawerDraft = sortByTime(nodes).map((n) => ({
    title: n.title || '',
    time: n.time || '',
    sources: (n.sources || []).join(','),
    url: n.url || '',
    deleted: !!n.deleted,
    origin: n.origin === 'user' ? 'user' : 'system',
  }));
  drawerRenderRows();
  drawerOpen();
}

function drawerRenderRows() {
  const box = $('#timeline-drawer-rows');
  if (!box) return;
  // 重绘前清掉挂在 body 上的时间面板，避免残留
  document.querySelectorAll('body > .dd-datetime').forEach((menu) => menu.remove());
  box.innerHTML = '';
  drawerDraft.forEach((row, index) => box.appendChild(drawerRowNode(row, index)));
  drawerRenderActions(box);
}

// 「添加节点」和「删除事件」并排放在行列表末尾
function drawerRenderActions(box) {
  const actions = el('div', 'drawer-rows-actions');
  const add = el('button', 'btn drawer-add', '+ 添加节点');
  add.type = 'button';
  add.addEventListener('click', () => {
    drawerDraft.push({ title: '', time: '', sources: '', url: '', deleted: false, origin: 'user' });
    drawerDraft = sortByTime(drawerDraft);
    drawerRenderRows();
    const rows = [...box.querySelectorAll('.draft-row')];
    const target = rows.find((node) => node.dataset.origin === 'user' && node.dataset.fresh === '1');
    if (target) target.querySelector('.draft-title').focus();
  });
  const remove = el('button', 'btn drawer-danger', '删除事件');
  remove.type = 'button';
  remove.title = '删除这个自定义事件';
  remove.addEventListener('click', deleteCustomEvent);
  actions.appendChild(add);
  actions.appendChild(remove);
  box.appendChild(actions);
}

function drawerRowNode(row, index) {
  const locked = row.origin !== 'user';
  const classes = ['draft-row'];
  if (row.deleted) classes.push('draft-row--deleted');
  if (locked) classes.push('draft-row--locked');
  const wrap = el('div', classes.join(' '));
  wrap.dataset.index = String(index);
  wrap.dataset.origin = row.origin;

  const head = el('div', 'draft-head');
  const title = el('input', 'draft-title');
  title.type = 'text';
  title.placeholder = '节点标题';
  title.value = row.title || '';
  title.readOnly = locked;
  title.addEventListener('input', () => { row.title = title.value; });
  head.appendChild(title);

  if (locked) {
    // 系统节点：内容只读，但允许删除 / 恢复
    head.appendChild(el('span', 'draft-tag', '系统'));
  }
  const toggle = el('button', row.deleted ? 'draft-del draft-del--restore' : 'draft-del', row.deleted ? '↺' : '×');
  toggle.type = 'button';
  toggle.title = row.deleted ? '恢复这个节点' : '删除这个节点';
  toggle.addEventListener('click', () => {
    row.deleted = !row.deleted;
    drawerRenderRows();
  });
  head.appendChild(toggle);
  wrap.appendChild(head);

  const line = el('div', 'draft-line');
  // 时间：只读输入 + 日历/时分下拉，点开框选，不接受手输
  const timeWrap = createDateTimePicker(row.time, locked, (value) => { row.time = value; });
  const sources = el('input');
  sources.type = 'text';
  sources.placeholder = '平台，逗号分隔';
  sources.value = row.sources || '';
  sources.readOnly = locked;
  sources.addEventListener('input', () => { row.sources = sources.value; });
  line.appendChild(timeWrap);
  line.appendChild(sources);

  const url = el('input');
  url.type = 'text';
  url.placeholder = '链接';
  url.value = row.url || '';
  url.readOnly = locked;
  url.addEventListener('input', () => { row.url = url.value; });

  wrap.appendChild(line);
  wrap.appendChild(url);
  return wrap;
}

function drawerOpen() {
  const mask = $('#timeline-drawer-mask');
  const drawer = $('#timeline-drawer');
  if (!mask || !drawer) return;
  mask.hidden = false;
  drawer.setAttribute('aria-hidden', 'false');
  // 同步：先摘掉 .open 触发回流，再挂上 → transition 一定从初始位移开始
  mask.classList.remove('open');
  drawer.classList.remove('open');
  void drawer.offsetWidth;
  mask.classList.add('open');
  drawer.classList.add('open');
}

function drawerClose() {
  const mask = $('#timeline-drawer-mask');
  const drawer = $('#timeline-drawer');
  if (!mask || !drawer) return;
  closeAllMenus();                       // 顺手收起时间面板
  document.querySelectorAll('body > .dd-datetime').forEach((menu) => menu.remove());
  mask.classList.remove('open');
  drawer.classList.remove('open');
  drawer.setAttribute('aria-hidden', 'true');
  window.setTimeout(() => { mask.hidden = true; }, 300);
}

async function drawerSave() {
  if (!currentCustomId) return;
  // 草稿里保留了已删除的节点（带 deleted 标记），保存时整条一起提交；
  // 落库顺序统一按时间升序，和界面展示保持一致
  const rows = sortByTime(drawerDraft)
    .map((row) => ({
      title: String(row.title || '').trim(),
      time: String(row.time || '').trim(),
      sources: String(row.sources || '').split(/[,，]/).map((s) => s.trim()).filter(Boolean),
      url: String(row.url || '').trim(),
      deleted: !!row.deleted,
    }))
    .filter((node) => node.title);
  if (!rows.some((node) => !node.deleted)) {
    flashStatus('error', '至少要保留一个未删除的节点');
    return;
  }
  const titleInput = $('#timeline-drawer-title');
  const nextTitle = titleInput ? titleInput.value.trim() : '';
  if (!nextTitle) {
    flashStatus('error', '事件标题不能为空');
    return;
  }
  const button = $('#timeline-drawer-save');
  button.disabled = true;
  try {
    // 标题改动也在这条保存链上一起提交（重命名已整合进抽屉）
    if (nextTitle !== ((currentCustomEvent && currentCustomEvent.title) || '')) {
      await window.netana.custom.rename({ custom_id: currentCustomId, title: nextTitle });
    }
    await window.netana.custom.setTimeline({ custom_id: currentCustomId, timeline: rows });
    drawerClose();
    await loadCustomEvents();
    await loadCustomDetail(currentCustomId, true);
  } catch (err) {
    flashStatus('error', `保存失败：${err && err.message}`);
  } finally {
    button.disabled = false;
  }
}

// 软删除节点：标记 deleted（可恢复），不参与热度/成员统计
async function removeCustomNode(node) {
  if (!currentCustomId || !currentCustomEvent) return;
  try {
    await window.netana.custom.updateNode({
      custom_id: currentCustomId,
      title: node.title || '',
      url: node.url || '',
      op: 'remove',
    });
    await loadCustomDetail(currentCustomId, true);
    flashStatus('live', '节点已删除，点「↺」可恢复');
  } catch (err) {
    flashStatus('error', `删除失败：${err && err.message}`);
  }
}

async function restoreCustomNode(node) {
  if (!currentCustomId || !currentCustomEvent) return;
  try {
    await window.netana.custom.updateNode({
      custom_id: currentCustomId,
      title: node.title || '',
      url: node.url || '',
      op: 'restore',
    });
    await loadCustomDetail(currentCustomId, true);
    flashStatus('live', '节点已恢复');
  } catch (err) {
    flashStatus('error', `恢复失败：${err && err.message}`);
  }
}

// 手动添加节点：标题必填，时间/链接/平台可选
async function addCustomNode() {
  if (!currentCustomId) return;
  const title = String($('#custom-node-title').value || '').trim();
  if (!title) { flashStatus('error', '节点标题不能为空'); return; }
  const date = String($('#custom-node-date').value || '').trim();
  const time = String($('#custom-node-time').value || '').trim();
  const stamp = date ? `${date}T${time || '00:00'}:00` : '';
  const url = String($('#custom-node-url').value || '').trim();
  const sources = String($('#custom-node-sources').value || '')
    .split(/[,，、;；|\s]+/).map((s) => s.trim()).filter(Boolean);
  const button = $('#custom-node-add');
  button.disabled = true;
  try {
    const result = await window.netana.custom.addNode({
      custom_id: currentCustomId,
      node: { time: stamp, title, url, sources },
    });
    $('#custom-node-title').value = '';
    $('#custom-node-url').value = '';
    $('#custom-node-sources').value = '';
    await loadCustomDetail(currentCustomId, true);
    flashStatus('live', `已添加节点（共 ${result.node_count} 个）`);
  } catch (err) {
    flashStatus('error', `添加失败：${err && err.message}`);
  } finally {
    button.disabled = false;
  }
}

// ---- 自定义事件：删除节点 / 重新生成简报 / 查相似 / 追加 ----
// 删除自定义事件：点一次直接删
async function deleteCustomEvent() {
  if (!currentCustomId) return;
  const buttons = ['#custom-delete-btn', '#timeline-drawer-rows .drawer-danger']
    .map((sel) => document.querySelector(sel))
    .filter(Boolean);
  buttons.forEach((button) => { button.disabled = true; });
  try {
    await window.netana.custom.delete({ custom_id: currentCustomId });
    drawerClose();
    await loadCustomEvents();
  } catch (err) {
    flashStatus('error', `删除失败：${err && err.message}`);
  } finally {
    buttons.forEach((button) => { button.disabled = false; });
  }
}

async function analyzeCustomEvent() {
  if (!currentCustomId) return;
  // 同 analyzeCurrentEvent：记住发起时的自定义事件 id，切换了就丢弃这次结果
  const startedId = currentCustomId;
  const button = $('#custom-analyze-btn');
  const node = $('#custom-summary');
  // 已有分析内容时保留原样，只改按钮和状态栏，避免"闪一下"
  const hasContent = !!node.querySelector('.q-llm');
  // 已有分析 → 直接按「重新生成」处理（忽略缓存）；首次生成才用缓存
  const force = hasContent;
  button.disabled = true;
  button.textContent = '分析中…';
  flashStatus('connecting', force ? '正在重新生成分析…' : '正在生成分析…');
  if (!hasContent) {
    node.className = 'llm-slot llm-center';
    node.textContent = force ? '正在重新生成分析…' : '正在生成分析…';
  }
  const stale = () => currentCustomId !== startedId;
  try {
    const result = await window.netana.custom.regenerate({ custom_id: startedId, force });
    if (stale()) return;                 // 已切到别的自定义事件：丢弃结果
    const html = llmHtml(result.summary || '');
    if (html) {
      node.className = '';
      node.innerHTML = html;
    } else {
      node.className = 'llm-slot llm-center';
      node.textContent = LLM_EMPTY_TEXT;
    }
    flashStatus('live', result.cached ? '读取本地缓存' : '分析已生成');
  } catch (err) {
    if (stale()) return;
    renderLlmInto('custom-summary', '', `分析失败：${err && err.message}`);
  } finally {
    if (!stale()) {
      button.disabled = false;
      syncRegenAvailability();           // 按最终内容决定是「分析事件」还是「重新生成分析」
    }
  }
}

async function openCustomSimilar() {
  if (!currentCustomId) return;
  // 抽屉里的操作不改左下角状态栏
  try {
    // 自定义事件存在本地：拿时间线标题去服务端做 jieba + Jaccard 相似检索
    const data = await window.netana.custom.get(currentCustomId);
    const event = (data && data.event) || {};
    const titles = (event.timeline || [])
      .filter((node) => !node.deleted)
      .map((node) => String(node.title || ''))
      .filter(Boolean);
    if (!titles.length) {
      flashStatus('error', '时间线还没有节点');
      return;
    }
    const resp = await window.netana.post('/api/similar', { titles, hours: 24, top: 5 });
    customSimilarCandidates = (resp && resp.candidates) || [];
    await loadManualEvents('custom');
    showMergePick();
    renderCustomMergeCandidates();
    showSimilarModal('custom');
  } catch (err) {
    flashStatus('error', `查相似失败：${err && err.message}`);
  }
}

function renderCustomMergeCandidates() {
  const box = $('#similar-modal-candidates');
  box.innerHTML = '';
  $('#similar-modal-meta').textContent = customSimilarCandidates.length
    ? `${customSimilarCandidates.length} 个相似事件` : '';
  if (!customSimilarCandidates.length) {
    box.appendChild(el('div', 'empty', '没有找到相似事件'));
    return;
  }
  customSimilarCandidates.forEach((cand, index) => {
    const row = el('label', 'row');
    row.style.cursor = 'pointer';
    const check = el('input', null, '');
    check.type = 'checkbox';
    check.id = `csim-${index}`;
    check.style.marginTop = '2px';
    row.appendChild(check);
    const main = el('div', 'row-main');
    main.appendChild(el('span', 'row-title', cand.title || ''));
    const bits = [`相似度 ${Math.round((Number(cand.score) || 0) * 100)}%`];
    if (cand.nodes && cand.nodes.length) bits.push(`${cand.nodes.length} 个节点`);
    main.appendChild(el('div', 'row-meta', bits.join(' ｜ ')));
    row.appendChild(main);
    box.appendChild(row);
  });
}

async function doCustomAppend() {
  if (!currentCustomId) return;
  await startMergeEdit({
    type: 'custom-append',
    targetId: currentCustomId,
    title: ($('#custom-title').textContent || '').trim(),
  });
}

// ---------------------------------------------------------------------------
// 任务监控
// ---------------------------------------------------------------------------
// ---------------------------------------------------------------------------
// 设备「多久没打开过界面」
//   null = 从来没打开过；数字 = 距最近一次「前台打开界面」的天数。
//   只看前台（uiLastSeen）——后台常驻的轮询会一直刷新最后活动时间，不能拿来显示"上次在线"。
// ---------------------------------------------------------------------------
const INACTIVE_DAYS_UI = 7;

function idleDaysFromSeen(lastSeen) {
  if (!lastSeen) return null;
  const ts = Date.parse(String(lastSeen).replace(' ', 'T'));
  if (!Number.isFinite(ts)) return null;
  const days = Math.floor((Date.now() - ts) / 86400000);
  return Math.max(0, days);
}

// 「上次在线」隔了几天：只看前台（uiLastSeen），后台轮询不算
function deviceUiIdleDays(item) {
  if (!item) return null;
  const seen = item.uiLastSeen || '';
  const own = idleDaysFromSeen(seen);
  const rawServer = typeof item.uiIdleDays === 'number' ? item.uiIdleDays : null;
  if (rawServer === null) return own;
  if (own === null) return rawServer;
  return Math.max(own, rawServer);
}
async function loadMonitor() {
  const tbody = $('#monitor-rows');
  // 加载期间不清空表格：保留上一批记录；首次进入把骨架行延迟 160ms，
  // 接口快的时候根本不会出现，慢的时候才顶上
  const cancelSkeleton = !tbody.children.length
    ? scheduleSkeleton(() => { if (!tbody.children.length) renderTableSkeleton(tbody, 6); })
    : null;
  renderMetricsPlaceholder('metrics-monitor', ['状态', '总耗时', '新增数据', '失败源']);
  try {
    const data = await window.netana.get('/api/monitor');
    if (cancelSkeleton) cancelSkeleton();
    tbody.innerHTML = '';
    const summary = data.summary;
    if (summary) {
      renderMetrics('metrics-monitor', [
        { label: '状态', value: summary.status },
        { label: '总耗时', value: `${summary.total_seconds}s` },
        { label: '新增数据', value: summary.new_count },
        { label: '失败源', value: summary.failed },
      ]);
    }
    // 按结束时间倒序显示：一批里各源是串行拉取的，完成时间本来就有先后；
    // 服务端已经按时间排好，这里再排一次做兜底（时间戳是 YYYY-MM-DD HH:MM:SS，直接比字符串即可）
    const runs = (data.runs || []).slice().sort(
      (a, b) => String(b.created_at || '').localeCompare(String(a.created_at || '')));
    runs.forEach((run) => {
      const tr = el('tr');
      tr.appendChild(el('td', null, run.created_at || ''));
      // 数据源统一显示英文源名（和侧栏下拉、热点榜单上的平台标签一致）；
      // 服务端同时给了中文 source_label，这里只在没有英文源名时兜底
      tr.appendChild(el('td', null, run.source || run.source_label || ''));
      // 状态标签和「授权管理」里那套一样（admin-tag on / bad）：绿=成功，红=失败
      const statusTd = el('td');
      statusTd.appendChild(el('span', run.ok ? 'admin-tag on' : 'admin-tag bad', run.ok ? '成功' : '失败'));
      tr.appendChild(statusTd);
      tr.appendChild(el('td', null, run.elapsed_ms !== null && run.elapsed_ms !== undefined
        ? (Number(run.elapsed_ms) / 1000).toFixed(2) : '-'));
      tr.appendChild(el('td', null, run.new_count ?? 0));
      tr.appendChild(el('td', run.error ? 'err' : '', run.error || '-'));
      tbody.appendChild(tr);
    });
    if (!(data.runs || []).length) {
      const tr = el('tr');
      const td = el('td', 'empty', '暂无采集记录');
      td.colSpan = 6;
      tr.appendChild(td);
      tbody.appendChild(tr);
    }
    renderMonitorFailures(data.failures || []);
    syncMonitorFailColumns();
  } catch (err) {
    tbody.innerHTML = '';
    const tr = el('tr');
    const td = el('td', 'empty', `加载失败：${err && err.message}`);
    td.colSpan = 6;
    tr.appendChild(td);
    tbody.appendChild(tr);
    renderMonitorFailures([]);
  }
}

// 让「失败任务」那张表的列边界跟上面「最近 60 次采集」逐列对齐：
// 上面保持原来的自动布局（列宽随内容），这里把它的实际列宽量出来，写成下面那张表的 colgroup。
function syncMonitorFailColumns() {
  const upper = ($('#monitor-rows') || {}).closest ? $('#monitor-rows').closest('table') : null;
  const lower = ($('#monitor-fail-rows') || {}).closest ? $('#monitor-fail-rows').closest('table') : null;
  if (!upper || !lower) return;
  const widths = [...upper.querySelectorAll('thead th')].map((th) => Math.round(th.getBoundingClientRect().width));
  if (!widths.length || widths.some((w) => !w)) return;
  let colgroup = lower.querySelector('colgroup');
  if (!colgroup) {
    colgroup = document.createElement('colgroup');
    lower.insertBefore(colgroup, lower.firstChild);
  }
  colgroup.innerHTML = '';
  widths.forEach((width, index) => {
    const col = document.createElement('col');
    // 最后一列不给固定宽度：让它吃掉剩余空间，也就能容纳换行的错误信息
    if (index < widths.length - 1) col.style.width = `${width}px`;
    colgroup.appendChild(col);
  });
}
// 任务监控下半段：只列失败任务（服务端 /api/monitor 的 failures 字段，最多 100 条）
function renderMonitorFailures(failures) {
  const tbody = $('#monitor-fail-rows');
  const counter = $('#monitor-fail-count');
  if (counter) counter.textContent = String(failures.length);
  if (!tbody) return;
  tbody.innerHTML = '';
  if (!failures.length) {
    const tr = el('tr');
    const td = el('td', 'empty', '没有失败的采集任务');
    td.colSpan = 6;
    tr.appendChild(td);
    tbody.appendChild(tr);
    return;
  }
  failures.forEach((run) => {
    const tr = el('tr');
    tr.appendChild(el('td', null, run.created_at || ''));
    tr.appendChild(el('td', null, run.source || run.source_label || ''));
    const statusTd = el('td');
    statusTd.appendChild(el('span', 'admin-tag bad', '失败'));
    tr.appendChild(statusTd);
    tr.appendChild(el('td', null, run.elapsed_ms !== null && run.elapsed_ms !== undefined
      ? (Number(run.elapsed_ms) / 1000).toFixed(2) : '-'));
    // 和上面那张表同一个列模板（失败任务新增恒为 0），列边界才对得上
    tr.appendChild(el('td', null, run.new_count ?? 0));
    tr.appendChild(el('td', 'err', run.error || '-'));
    tbody.appendChild(tr);
  });
}

// ---------------------------------------------------------------------------
// 页面切换
// ---------------------------------------------------------------------------
// 顶部吸顶 header 的文案（标题 / BETA 徽标 / 右侧采集时间）随页面切换
const PAGE_TITLES = {
  dashboard: '网络看板',
  events: '事件追踪',
  custom: '自定义事件',
  sources: '数据源',
  rank: '在线时长榜',
  notice: '通知中心',
  monitor: '任务监控',
  admins: '授权管理',
  settings: '设置选项',
};

function syncStickyHeader(name) {
  const text = $('#page-title-text');
  if (text) text.textContent = PAGE_TITLES[name] || '';
  const badge = $('#page-badge');
  if (badge) badge.style.display = name === 'dashboard' ? '' : 'none';
  // 采集时间在所有页面都显示（不再只跟着看板页）
}

function switchPage(name) {
  // 受限模式（未授权/停用/到期）只能看设置页；其它页面此时连入口都没有
  if ((accessState !== 'ok' || versionOutdated || serverBusy) && name !== 'settings') name = 'settings';
  // 授权管理的两个右侧栏不跟着切页跑：换页就收起来，免得挡在新页面上
  closeSideDrawer('admin-add');
  closeSideDrawer('admin-apply');
  closeSideDrawer('admin-dev');
  closeSideDrawer('admin-log');
  currentPage = name;
  document.querySelectorAll('.page').forEach((node) => node.classList.remove('active'));
  document.querySelectorAll('.nav-btn').forEach((node) => {
    node.classList.toggle('active', node.dataset.page === name);
  });
  const page = document.getElementById(`page-${name}`);
  if (page) page.classList.add('active');
  syncStickyHeader(name);
  // 换页后回到顶部，避免上一页的滚动位置带到新页面
  const scroller = document.querySelector('.main-scroll-container');
  if (scroller) scroller.scrollTop = 0;
  document.getElementById('sb-dash').classList.toggle('hidden', name !== 'dashboard');
  document.getElementById('sb-events').classList.toggle('hidden', name !== 'events');

  if (name === 'events') {
    if (!events.length) loadEvents();
    else scheduleEventVirtualRender();
  }
  if (name === 'monitor') loadMonitor();
  if (name === 'admins') loadAdminPage();
  // 授权管理页开着时每 20 秒刷一次：别处改的勿扰/通知开关能及时反映到这张表上
  if (adminAutoTimer) { window.clearInterval(adminAutoTimer); adminAutoTimer = null; }
  if (name === 'admins') {
    adminAutoTimer = window.setInterval(() => {
      if (currentPage !== 'admins') {
        window.clearInterval(adminAutoTimer);
        adminAutoTimer = null;
        return;
      }
      loadAdminPage();
    }, 20000);
  }
  if (name === 'custom') loadCustomEvents();
  if (name === 'sources' && typeof window.__loadSourcesPage === 'function') window.__loadSourcesPage();
  if (name === 'rank') loadLeaderboardPage();
  if (name === 'notice') loadNoticeList();
  // 先按已知授权状态套一遍卡片显隐（同步），再异步读设置：否则卡片会先全显示再收起
  if (name === 'settings') applyAccess();
  if (name === 'settings') loadSettingsPage();
  // 切回看板：默认筛选下用最新推送数据直接重绘；用户改过筛选条件时
  // （数据源 / Top N / 词频范围）必须按当前条件重新拉取——
  // 主进程推送的是无过滤数据，直接渲染会让「跨平台热点」显示为空
  if (name === 'dashboard') {
    const isDefault = !source && topN === 10 && scope === '最近 24 小时';
    if (dashboard && isDefault) renderDashboard();
    else loadDashboard();
  }
  // 图表在隐藏状态下没有尺寸，显示后在布局稳定后的下一帧统一重排
  resizeCharts();
}

// ---------------------------------------------------------------------------
// 设置页：API Key 本地保存（打码显示）+ 开发者选项（连接方式）
// ---------------------------------------------------------------------------
function maskApiKey(key) {
  const value = String(key || '').trim();
  if (!value) return '未设置';
  if (value.length <= 8) return `${value.slice(0, 2)}****`;
  return `${value.slice(0, 4)}****${value.slice(-4)}`;
}

// ---- 勿扰模式：状态在服务端（存到期时间），设置页只负责展示 + 上报 ----
// 刚保存的档位：保存回包缺 mode 时优先用它，避免「自定义」被按剩余时间猜成 24h
let lastDndMode = '';

function formatDndHours(remainMinutes) {
  const h = Math.max(0.1, Math.round((Number(remainMinutes) || 0) / 60 * 10) / 10);
  return Number.isInteger(h) ? String(h) : h.toFixed(1);
}

// 剩余分钟：优先按服务端给的到期时间自己算（不依赖服务端算的 remainMinutes），算不出来才用它。
// 勿扰最长 24 小时：算出来超过 ~25 小时多半是两端时钟不一致，退回服务端给的数值。
function remainMinutesOf(dnd) {
  const until = String((dnd && dnd.until) || '').trim();
  if (until) {
    const t = Date.parse(until.replace(/-/g, '/'));
    if (Number.isFinite(t)) {
      const mins = Math.round((t - Date.now()) / 60000);
      if (mins > 0 && mins <= 25 * 60) return mins;
    }
  }
  return Math.max(0, Number(dnd && dnd.remainMinutes) || 0);
}

function renderDndBadge(dnd) {
  // 勿扰中：刷新按钮左边亮一个铃铛（斜杠）图标，悬停看剩余时间。
  // 注意：全站提示气泡（initTooltips）首次悬停会把 title 抄进 data-tip 并删掉 title，
  // 之后只认 data-tip——所以这里必须同时更新 data-tip，否则气泡会一直显示第一次的值。
  const bell = $('#dnd-bell');
  dndActiveState = {
    active: !!(dnd && dnd.active),
    remainMinutes: remainMinutesOf(dnd),
  };
  if (!bell) return;
  if (dndActiveState.active) {
    const text = `剩余${formatDndHours(dndActiveState.remainMinutes)}小时`;
    bell.hidden = false;
    bell.dataset.tip = text;
    bell.removeAttribute('title');
  } else {
    bell.hidden = true;
    delete bell.dataset.tip;
    bell.removeAttribute('title');
  }
}

// 最近一次已知的勿扰状态：进设置页先拿它同步渲染，避免先闪一下「开勿扰之前」的样子
let lastDndState = { active: false, until: '', remainMinutes: 0, mode: '' };

function renderDndCard(dnd) {
  const modeSel = $('#dnd-mode');
  const hours = $('#dnd-hours');
  if (!modeSel) return;
  const active = !!(dnd && dnd.active);
  const remain = remainMinutesOf(dnd);
  lastDndState = {
    active,
    until: String((dnd && dnd.until) || ''),
    remainMinutes: remain,
    mode: String((dnd && dnd.mode) || ''),
  };
  if (!active) {
    lastDndMode = '';
    modeSel.value = 'off';
    if (hours) hours.hidden = true;
  } else {
    // 优先用服务端记住的档位（或刚保存的档位）；都没有时按剩余时间估算
    const fromServer = (dnd && typeof dnd.mode === 'string' && dnd.mode) ? dnd.mode : '';
    const preset = fromServer || lastDndMode;
    let mode = (['1h', '4h', '24h', 'custom'].includes(preset)) ? preset : '';
    if (!mode) {
      if (remain <= 60) mode = '1h';
      else if (remain <= 240) mode = '4h';
      else if (remain <= 1440) mode = '24h';
      else mode = 'custom';
    }
    modeSel.value = mode;
    if (hours) {
      hours.hidden = mode !== 'custom';
      hours.value = String(Math.max(1, Math.min(24, Math.round(remain / 60) || 1)));
    }
  }
  refreshDropdown('dnd-mode');
  renderDndBadge(dnd);
  // 使用偏好行里的当前状态文案（设置详情在弹窗里改）
  const cur = $('#dnd-current');
  if (cur) {
    if (!active) {
      cur.textContent = '关闭';
    } else {
      const modeNow = String(modeSel.value || '');
      const label = modeNow === 'custom'
        ? `自定义 ${formatDndHours(remain)} 小时`
        : ({ '1h': '1 小时', '4h': '4 小时', '24h': '24 小时' }[modeNow] || `${formatDndHours(remain)} 小时`);
      cur.textContent = label;
    }
  }
}

async function refreshDndCard() {
  const hasCard = $('#dnd-mode');
  if (!hasCard) return;
  try {
    const me = await window.netana.get('/api/me');
    const serverMode = String((me && me.dndMode) || '');
    if (me && me.dndActive && serverMode) lastDndMode = serverMode;   // 服务端有档位就记下来
    renderDndCard({
      active: !!(me && me.dndActive),
      until: String((me && me.dndUntil) || ''),
      remainMinutes: Number((me && me.dndRemainMinutes) || 0),
      mode: serverMode,
    });
  } catch (_err) {
    renderDndCard(null);
  }
}

let settingsSnapshot = null;   // 上次读到的设置：再次进入设置页先用它铺满，避免"先空后填"的加载痕迹

function renderSettingsPage(data) {
  const mode = (data && data.connectionMode) === 'ssh' ? 'ssh' : 'tunnel';
  $('#conn-mode').value = mode;
  refreshDropdown('conn-mode');
  $('#ssh-host').value = (data && data.sshHost) || '';
  if ($('#watermark-mode')) {
    // 水印是"实际生效值"：内网穿透强制开启、只有 SSH 模式才可能是关。
    // 改完原生 select 必须刷一次自绘下拉，否则卡片上还显示上一个连接方式的旧值
    // （表现就是"界面说显示 / 其实没显示"，或反过来）。
    $('#watermark-mode').value = (data && data.watermark) === 'off' ? 'off' : 'on';
    refreshDropdown('watermark-mode');
  }
  // 先用「上次已知的勿扰状态」同步渲染一次（一进页面就是正确状态），再异步按服务端刷新
  renderDndCard(lastDndState);
  refreshDndCard();                    // 勿扰状态在服务端：进设置页时按 /api/me 刷一次
  const deviceCode = String((data && data.deviceCode) || '');
  const codeInput = $('#device-code');
  if (codeInput) codeInput.value = deviceCode || '—';
  if ($('#device-name')) $('#device-name').value = deviceName || '—';
  // 版本号单独一张卡：版本过旧的弹窗里就不用再写"本机 x，需要 y"了
  if ($('#app-version')) $('#app-version').textContent = String((data && data.version) || '') || '—';
  if ($('#device-expire')) $('#device-expire').textContent = deviceExpireLabel;
  const key = String((data && data.apiKey) || '');
  // 不单独占一行显示「未设置」：把状态塞进输入框的占位提示里，卡片更干净
  const keyInput = $('#api-key-input');
  keyInput.value = '';
  keyInput.placeholder = key ? `已保存 ${maskApiKey(key)}` : '未设置';
  // 设置卡片和导航按当前授权状态重绘一遍（管理员入口以服务端 /api/me 为准）
  applyAccess();
  // 终端档案 / 活跃日历：先用上次的数据铺满，再异步刷新
  if (profileActivity) renderProfileCard(profileActivity);
  if (statsCache && statsCache.days) renderStatsCalendar();
  refreshProfileCard();                // 称号 / 进度 / 成就（服务端心跳数据）
  refreshActiveCalendar();             // 活跃日历：近一年每日活跃
}

async function loadSettingsPage() {
  // 再次进入设置页：先用上次快照同步铺满，避免出现「— / 空卡片」的加载痕迹
  if (settingsSnapshot) renderSettingsPage(settingsSnapshot);
  try {
    const data = await window.netana.settings.get();
    if (data) {
      settingsSnapshot = data;
      renderSettingsPage(data);
    }
  } catch (_err) {
    if (!settingsSnapshot) {
      $('#api-key-input').value = '';
      $('#api-key-input').placeholder = '读取失败';
    }
  }
}

// ---------------------------------------------------------------------------
// 终端档案（设置页首卡）：设备节点 + 称号 + 进度条 + 成就
// ---------------------------------------------------------------------------
const PROFILE_TITLE_STEPS = [0, 300, 600, 1200, 3000, 6000];
const PROFILE_ACHIEVEMENTS = {
  dark_watch: '暗夜守望者',
  schrodinger: '薛定谔的用户',
  version_refugee: '版本号难民',
  refresher: '狂怒的刷新键',
};
const PROFILE_LEVEL_HINT = {
  4: '可全服广播（每天 1 次）',
  5: '可改称号后缀（每月 1 次）、置顶时长榜（每周 1 次）',
  6: '最高称号',
};
let profileActivity = null;

// 服务端按秒记账，这里统一换算成「X 小时 Y 分钟」展示（不足 1 分钟按 1 分钟算，不显示秒）
function profileDuration(seconds) {
  const s = Math.max(0, Math.floor(Number(seconds) || 0));
  const m = Math.floor(s / 60);
  if (m < 1) return '0 分钟';
  if (m < 60) return `${m} 分钟`;
  const h = Math.floor(m / 60);
  return `${h} 小时${m % 60 ? ` ${m % 60} 分钟` : ''}`;
}

function profileMinutes(min) {
  return profileDuration((Number(min) || 0) * 60);
}

function profileLevel(total) {
  let lv = 1;
  PROFILE_TITLE_STEPS.forEach((step, i) => { if (total >= step) lv = i + 1; });
  return lv;
}

function renderProfileCard(data) {
  const title = $('#profile-title');
  if (!title) return;
  profileActivity = data || null;
  if (!data || !data.title) {
    title.textContent = '—';
    title.style.color = '';
    if ($('#profile-sub')) $('#profile-sub').textContent = '';
    if ($('#profile-progress-bar')) $('#profile-progress-bar').style.width = '0';
    if ($('#profile-progress-text')) $('#profile-progress-text').textContent = '';
    if ($('#profile-achievements')) $('#profile-achievements').innerHTML = '';
    hideProfilePerks();
    return;
  }
  const full = `${data.title}${data.titleSuffix ? ` ${data.titleSuffix}` : ''}`;
  title.textContent = full;
  title.style.color = data.titleColor || '';
  const totalSeconds = Number(data.totalSeconds) || 0;
  const total = Math.floor(totalSeconds / 60);
  const lv = profileLevel(total);
  if ($('#profile-sub')) {
    $('#profile-sub').textContent = `累计 ${profileDuration(totalSeconds)} · 今日 ${profileDuration(data.todaySeconds)}` +
      (Number(data.streakDays) > 0 ? ` · 连续 ${data.streakDays} 天` : '');
  }
  const prevStep = PROFILE_TITLE_STEPS[Math.min(lv, PROFILE_TITLE_STEPS.length) - 1] || 0;
  const nextStep = lv < PROFILE_TITLE_STEPS.length ? PROFILE_TITLE_STEPS[lv] : 0;
  const percent = nextStep > 0
    ? Math.min(100, Math.max(0, Math.round(((total - prevStep) / (nextStep - prevStep)) * 100)))
    : 100;
  if ($('#profile-progress-bar')) $('#profile-progress-bar').style.width = `${percent}%`;
  if ($('#profile-progress-text')) {
    $('#profile-progress-text').textContent = nextStep > 0
      ? `距「${data.nextTitle}」还差 ${profileDuration(data.nextNeedSeconds)}`
      : (PROFILE_LEVEL_HINT[lv] || '');
  }
  const box = $('#profile-achievements');
  if (box) {
    box.innerHTML = '';
    (data.achievements || []).forEach((id) => {
      box.appendChild(el('span', 'profile-chip', PROFILE_ACHIEVEMENTS[id] || id));
    });
  }
  {
    const rowSuffix = $('#profile-suffix-row');
    const rowTop = $('#profile-top');
    const rowBroadcast = $('#profile-broadcast');
    const showSuffix = lv >= 5;
    const showBroadcast = lv >= 4;
    if (rowSuffix) rowSuffix.hidden = !showSuffix;
    if (rowTop) rowTop.hidden = !showSuffix;
    if (rowBroadcast) rowBroadcast.hidden = !showBroadcast;
  }
}

// 没有档案数据时：称号特权整栏隐藏
function hideProfilePerks() {
  ['#profile-suffix-row', '#profile-top', '#profile-broadcast'].forEach((sel) => {
    const row = $(sel);
    if (row) row.hidden = true;
  });
}

async function refreshProfileCard() {
  if (!$('#profile-title')) return;
  try {
    const data = await window.netana.get('/api/activity/me');
    renderProfileCard((data && data.activity) || null);
  } catch (_err) {
    if (!profileActivity) renderProfileCard(null);
  }
}

// ---- 时长榜 ----
let rankWindow = 'today';

// 置顶标记：和表格里的标签同形状的小徽标
function rankPinBadge() {
  return el('span', 'rank-pin', '置顶');
}

async function loadLeaderboardPage() {
  const list = $('#rank-list');
  if (!list) return;
  // 已有排行就先留着（切换今日/本周时不要闪一下「加载中」），等新数据回来直接替换
  if (!list.querySelector('.rank-row')) {
    list.innerHTML = '';
    list.appendChild(el('div', 'rank-hint', '加载中…'));
  }
  try {
    const data = await window.netana.get(`/api/leaderboard?window=${rankWindow}`);
    let selfCode = '';
    try { selfCode = await currentDeviceCode(); } catch (_err) { /* 读不到就都不标 */ }
    const items = (data && data.items) || [];
    list.innerHTML = '';
    if (!items.length) { list.appendChild(el('div', 'rank-hint', '还没有数据')); return; }
    items.forEach((item, index) => {
      const row = el('div', 'rank-row');
      row.appendChild(el('span', 'rank-no', String(index + 1)));
      const name = el('span', 'rank-name');
      const nameText = el('span', item.code === selfCode ? 'rank-self' : null,
        item.name || String(item.code || '').slice(-6));
      name.appendChild(nameText);
      if (item.title) {
        const tag = el('span', 'rank-title', `「${item.title}${item.titleSuffix ? ` ${item.titleSuffix}` : ''}」`);
        tag.style.marginLeft = '8px';
        if (item.titleColor) tag.style.color = item.titleColor;
        name.appendChild(tag);
      }
      row.appendChild(name);
      if (item.pinned) row.appendChild(rankPinBadge());
      row.appendChild(el('span', 'rank-minutes', profileDuration(item.windowSeconds)));
      list.appendChild(row);
    });
  } catch (err) {
    list.innerHTML = '';
    list.appendChild(el('div', 'rank-hint', `加载失败：${err.message}`));
  }
}

// 把服务端给的 days 规整成「严格一年（371 天）且右端=今天」：
// 服务端只保留多少天都能画满，没有数据的格子补 0。
// ---- 通知中心：本周 / 全部 列表；点开走应用内模态（不再开独立窗口） ----
let noticeWindow = 'week';
let noticeList = [];

function updateNoticeBadge(count) {
  const badge = $('#notice-badge');
  if (!badge) return;
  badge.hidden = (Number(count) || 0) <= 0;
}

function applyNoticeItems(items) {
  updateNoticeBadge(Array.isArray(items) ? items.length : 0);
}

async function refreshNoticeData() {
  try {
    const data = await window.netana.get(`/api/notice/list?window=${noticeWindow}`);
    noticeList = (data && data.items) || [];
  } catch (_err) {
    noticeList = [];
  }
}

// 红点 = 未读数：按「全部」窗口实时算一次，打开/已读/回答后立刻刷新，不用等 60 秒轮询
async function refreshNoticeBadge() {
  try {
    const data = await window.netana.get('/api/notice/list?window=all');
    const items = (data && data.items) || [];
    updateNoticeBadge(items.filter((item) => item && !item.read).length);
  } catch (_err) { /* 接口失败就保持现状 */ }
}

async function loadNoticeList() {
  const box = $('#notice-list');
  if (!box) return;
  await refreshNoticeData();
  renderNoticeList();
  refreshNoticeBadge();
}

function renderNoticeList() {
  const box = $('#notice-list');
  if (!box) return;
  box.innerHTML = '';
  if (!noticeList.length) {
    box.appendChild(el('div', 'rank-hint', '暂无通知'));
    return;
  }
  noticeList.forEach((item) => {
    const row = el('div', 'notice-item');
    if (!item.read) row.appendChild(el('span', 'notice-item-dot'));
    const body = el('div', 'notice-item-body');
    body.appendChild(el('div', 'notice-item-title', item.title || '通知'));
    const meta = [item.at, item.fromName ? `来自 ${item.fromName}` : ''].filter(Boolean).join(' · ');
    body.appendChild(el('div', 'notice-item-meta', meta));
    row.appendChild(body);
    if (!item.read) row.classList.add('unread');
    row.addEventListener('click', () => openNoticeView(item));
    box.appendChild(row);
  });
}

function noticeBlockEl(block) {
  const kind = String(block && block.type || '');
  const wrap = el('div', 'blk');
  if (kind === 'text') {
    wrap.appendChild(el('div', 'blk-text', block.text || ''));
    return wrap;
  }
  const label = el('div', 'blk-label');
  label.appendChild(el('span', null, String(block.label || '')));
  if (block.required) label.appendChild(el('span', null, ' · 必填'));
  wrap.appendChild(label);
  if (kind === 'input') {
    const input = document.createElement('input');
    input.type = 'text';
    input.className = 'blk-input';
    input.maxLength = 500;
    input.placeholder = block.placeholder || '在这里填写';
    input.dataset.blockId = String(block.id || '');
    wrap.appendChild(input);
    return wrap;
  }
  const group = el('div', 'blk-options');
  const name = `notice_${block.id || 'x'}`;
  (block.options || []).forEach((option) => {
    const item = el('label', 'blk-option');
    const box = document.createElement('input');
    box.type = block.multiple ? 'checkbox' : 'radio';
    box.name = name;
    box.value = String(option);
    box.dataset.blockId = String(block.id || '');
    item.appendChild(box);
    item.appendChild(el('span', null, String(option)));
    group.appendChild(item);
  });
  wrap.appendChild(group);
  return wrap;
}

let noticeViewCurrent = null;

function openNoticeView(item) {
  noticeViewCurrent = item;
  const mask = $('#notice-view-mask');
  const modal = $('#notice-view-modal');
  if (!mask || !modal) return;
  if ($('#notice-view-title')) $('#notice-view-title').textContent = item.title || '通知';
  if ($('#notice-view-meta')) {
    $('#notice-view-meta').textContent = [item.at, item.fromName ? `来自 ${item.fromName}` : '']
      .filter(Boolean).join(' · ');
  }
  const hint = $('#notice-view-hint');
  if (hint) hint.hidden = true;
  const body = $('#notice-view-body');
  if (body) {
    body.innerHTML = '';
    (item.blocks || []).forEach((block) => body.appendChild(noticeBlockEl(block)));
    // 之前提交过答案就回填
    const saved = item.values || {};
    body.querySelectorAll('.blk-input').forEach((node) => {
      const v = saved[node.dataset.blockId];
      if (typeof v === 'string') node.value = v;
    });
    body.querySelectorAll('.blk-options input').forEach((node) => {
      const v = saved[node.dataset.blockId];
      if (Array.isArray(v) && v.includes(node.value)) node.checked = true;
    });
    // 已提交：答案锁定，只读查看；想改的话点「关闭」清掉再重新作答
    if (item.answered) {
      body.querySelectorAll('input').forEach((node) => { node.disabled = true; });
    }
  }
  const submitBtn = $('#notice-view-submit');
  // 纯通知（没有输入/选择模块）没有东西可交，不显示提交按钮；已提交的也只读
  const interactive = typeof item.interactive === 'boolean'
    ? item.interactive
    : (item.blocks || []).some((b) => b && (b.type === 'input' || b.type === 'choice'));
  if (submitBtn) submitBtn.hidden = !!item.answered || !interactive;
  mask.hidden = false;
  modal.hidden = false;
  void modal.offsetWidth;
  mask.classList.add('open');
  modal.classList.add('open');
  // 打开即算已读（「已回答」要等点了提交才算）；红点立刻刷新，不等下一轮轮询
  const id = String(item.id || '');
  if (!item.read && window.netana.notice && window.netana.notice.ack) {
    window.netana.notice.ack([id]);
    item.read = true;
    refreshNoticeBadge();
  }
}

function collectNoticeValues() {
  const values = {};
  document.querySelectorAll('#notice-view-body .blk-input').forEach((node) => {
    const value = String(node.value || '').trim();
    if (value) values[node.dataset.blockId] = value;
  });
  document.querySelectorAll('#notice-view-body .blk-options input:checked').forEach((node) => {
    const id = node.dataset.blockId;
    if (!Array.isArray(values[id])) values[id] = [];
    values[id].push(node.value);
  });
  return values;
}

function closeNoticeViewPanel() {
  const mask = $('#notice-view-mask');
  const modal = $('#notice-view-modal');
  if (!mask || !modal) return;
  mask.classList.remove('open');
  modal.classList.remove('open');
  noticeViewCurrent = null;
  window.setTimeout(() => { mask.hidden = true; modal.hidden = true; }, 200);
}

// 关闭：清除已存的作答（已读记录保留），通知回到「未回答」——关闭 = 放弃重答
async function closeNoticeView() {
  const item = noticeViewCurrent;
  closeNoticeViewPanel();
  if (item && item.answered && window.netana.notice && window.netana.notice.clear) {
    try { await window.netana.notice.clear(String(item.id || '')); } catch (_err) { /* ignore */ }
  }
  loadNoticeList();
}

// 提交：必填项必须填完；提交后记为「已回答」，之后再次打开会回填并可改
async function submitNoticeView() {
  const item = noticeViewCurrent;
  if (!item) return;
  const hint = $('#notice-view-hint');
  const btn = $('#notice-view-submit');
  const body = $('#notice-view-body');
  const missing = [];
  (item.blocks || []).forEach((block, index) => {
    if (!block || !block.required || (block.type !== 'input' && block.type !== 'choice')) return;
    const wrap = body && body.children[index];
    if (!wrap) return;
    let filled = false;
    if (block.type === 'input') {
      const input = wrap.querySelector('.blk-input');
      filled = !!String((input && input.value) || '').trim();
    } else {
      filled = !!wrap.querySelector('.blk-options input:checked');
    }
    wrap.classList.toggle('notice-view-invalid', !filled);
    if (!filled) missing.push(block.label || `第 ${index + 1} 项`);
  });
  if (missing.length) {
    if (hint) {
      hint.textContent = `还有 ${missing.length} 项必填未填写：${missing.join('、')}`;
      hint.hidden = false;
    }
    return;
  }
  if (body) body.querySelectorAll('.blk').forEach((node) => node.classList.remove('notice-view-invalid'));
  if (hint) hint.hidden = true;
  if (btn) btn.disabled = true;
  try {
    const values = collectNoticeValues();
    if (Object.keys(values).length && window.netana.notice && window.netana.notice.answer) {
      await window.netana.notice.answer(String(item.id || ''), values);
    }
    closeNoticeViewPanel();
    flashStatus('live', '已提交');
    loadNoticeList();
  } catch (err) {
    if (hint) { hint.textContent = String((err && err.message) || '提交失败'); hint.hidden = false; }
  } finally {
    if (btn) btn.disabled = false;
  }
}

function normalizeActivityDays(stats) {
  const map = {};
  ((stats && stats.days) || []).forEach((day) => {
    if (day && day.date) map[day.date] = Number(day.seconds) || 0;
  });
  // 和 GitHub 一样按「周」对齐：从 52 周前那一周的周日开始、到今天结束，
  // 这样左起第一列就是完整的周日→周六（左侧顶部不会有缺格），右侧是本周。
  const today = new Date();
  const thisSunday = new Date(today.getFullYear(), today.getMonth(), today.getDate() - today.getDay());
  const start = new Date(thisSunday.getFullYear(), thisSunday.getMonth(), thisSunday.getDate() - 52 * 7);
  const pad = (n) => String(n).padStart(2, '0');
  const out = [];
  for (let d = new Date(start); d <= today; d.setDate(d.getDate() + 1)) {
    const key = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
    out.push({ date: key, seconds: map[key] || 0 });
  }
  return out;
}

let statsCache = null;

async function refreshActiveCalendar() {
  if (!$('#stats-calendar')) return;
  // 先用缓存（没有就整年空日历）铺满，等接口回来再刷新，避免卡片先空一下
  if (!statsCache) statsCache = {};
  if (!statsCache.days) statsCache.days = normalizeActivityDays(null);
  renderStatsCalendar();
  try {
    const data = await window.netana.get('/api/activity/stats');
    statsCache = data && data.stats ? data.stats : {};
  } catch (_err) {
    statsCache = {};
  }
  statsCache.days = normalizeActivityDays(statsCache);
  renderStatsCalendar();
}

// 活跃日历：GitHub 原样（10px 方块、3px 间距，左对齐，放不下就横向滚动）
function renderStatsCalendar() {
  const box = $('#stats-calendar');
  const months = $('#cal-months');
  if (!box) return;
  const days = (statsCache && statsCache.days) || normalizeActivityDays(null);
  if (!days.length) return;
  const first = new Date(`${days[0].date.replace(/-/g, '/')} 00:00:00`);
  const pad = Number.isNaN(first.getTime()) ? 0 : first.getDay();     // 周日=0
  const weeks = Math.ceil((pad + days.length) / 7);
  const SIZE = 10;
  const GAP = 3;
  const levelOf = (seconds) => {
    const s = Number(seconds) || 0;
    if (s <= 0) return 0;
    if (s < 20 * 60) return 1;
    if (s < 60 * 60) return 2;
    if (s < 180 * 60) return 3;
    return 4;
  };
  // 月份标签：只在「某月 1 号」所在的那一列标（开头不足月的部分不标），
  // 每段宽度铺到下一个标签前一列，标签彼此不会重叠；只占一列的月份不标。
  if (months) {
    months.innerHTML = '';
    const MONTHS_EN = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    // GitHub 的算法：某个月的标签放在「该月第一个完整的周日」那一列
    const cols = new Array(weeks).fill('');
    let lastMonth = -1;
    for (let w = 0; w < weeks; w += 1) {
      for (let r = 0; r < 7; r += 1) {
        const index = w * 7 + r - pad;
        if (index < 0 || index >= days.length) continue;
        const d = new Date(`${days[index].date.replace(/-/g, '/')} 00:00:00`);
        if (Number.isNaN(d.getTime()) || d.getDay() !== 0) continue;   // 只看周日
        if (d.getMonth() !== lastMonth) {
          cols[w] = MONTHS_EN[d.getMonth()] || '';
          lastMonth = d.getMonth();
        }
      }
    }
    // 连续同一月份合成一组
    const groups = [];
    let cursor = 0;
    while (cursor < weeks) {
      let end = cursor;
      while (end + 1 < weeks && cols[end + 1] === cols[cursor]) end += 1;
      groups.push({ label: cols[cursor], cols: end - cursor + 1 });
      cursor = end + 1;
    }
    // 右端是当月且只有几天：去掉标签（和 GitHub 右侧一致）
    const todayMonth = MONTHS_EN[new Date().getMonth()];
    for (let i = groups.length - 1; i >= 0; i -= 1) {
      if (!groups[i].label) continue;
      if (groups[i].label === todayMonth) groups[i].label = '';
      break;
    }
    groups.forEach((group) => {
      const span = el('span', null, group.label);
      span.style.width = `${group.cols * (SIZE + GAP)}px`;
      months.appendChild(span);
    });
  }
  box.innerHTML = '';
  for (let w = 0; w < weeks; w += 1) {
    for (let r = 0; r < 7; r += 1) {
      const index = w * 7 + r - pad;
      const day = index >= 0 && index < days.length ? days[index] : null;
      const cell = el('div', 'cal-cell');
      if (day) {
        cell.classList.add(`lv${levelOf(day.seconds)}`);
        // GitHub 同款：悬停出现一个小提示（在点的上方、没有小尾巴），不用系统原生 title
        const n = Number(day.seconds) || 0;
        const label = n > 0 ? `· ${profileDuration(n)}` : '· 无活跃记录';
        cell.dataset.tip = `${day.date} ${label}`;
        cell.dataset.tipAbove = '1';
        cell.dataset.tipNoCaret = '1';
      } else {
        cell.style.visibility = 'hidden';
      }
      box.appendChild(cell);
    }
  }
}

async function saveConnectionSettings() {
  try {
    const mode = $('#conn-mode').value === 'ssh' ? 'ssh' : 'tunnel';
    const res = await window.netana.connection.set({
      mode,
      sshHost: $('#ssh-host').value,
    });
    const applied = (res && res.mode) === 'ssh' ? 'ssh' : 'tunnel';
    // 下拉是自绘组件：程序改了原生 select 之后要手动刷一下标签，否则界面还显示旧值
    if ($('#conn-mode')) $('#conn-mode').value = applied;
    refreshDropdown('conn-mode');
    flashStatus('live', applied === 'ssh' ? '已切到 SSH，正在建立隧道…' : '已切到内网穿透，正在连接…');
    // 不再整页 loadSettingsPage：它先用旧快照渲染一遍、再拉接口渲染第二遍。
    // 这里只同步这张卡 + 更新快照。
    try { settingsSnapshot = await window.netana.settings.get(); } catch (_err) { /* 拿不到就用现有值 */ }
    // 水印的实际状态跟着连接方式变：内网穿透强制开启，切完要重画一次
    await initWatermark();
    // 管理员特权只在 SSH 模式下生效：切完连接方式要重新问一次服务端
    await loadAccess();
    // 切连接方式要重建隧道（ssh -L 要几百毫秒~几秒），第一次问可能正好撞在"还没通"上，
    // 所以再补几次，通了好马上出入口，不用干等 20 秒的轮询
    retryAccessBurst();
  } catch (err) {
    flashStatus('error', `切换失败：${err && err.message}`);
  }
}

// 切换连接方式后短时间内多问几次 /api/me
function retryAccessBurst(delays = [600, 1500, 3000, 6000, 10000]) {
  delays.forEach((ms) => {
    window.setTimeout(() => { loadAccess(); }, ms);
  });
}

async function saveApiKey() {
  // 弹窗里的确定：保存新 Key 到本机（不需要审核）
  const key = String($('#apikey-input-modal') ? $('#apikey-input-modal').value : '' || '').trim();
  const hint = $('#apikey-hint');
  if (!key) {
    if (hint) { hint.textContent = '请填写 API Key'; hint.className = 'notice-hint'; hint.hidden = false; }
    return;
  }
  const btn = $('#apikey-submit');
  if (btn) btn.disabled = true;
  try {
    await window.netana.settings.setApiKey(key);
    const keyInput = $('#api-key-input');
    if (keyInput) {
      keyInput.value = '';
      keyInput.placeholder = `已保存 ${maskApiKey(key)}`;
    }
    // 同样不整页重渲染：只更新占位提示 + 快照，避免卡片内容先回旧值再刷新
    try { settingsSnapshot = await window.netana.settings.get(); } catch (_err) { /* ignore */ }
    closeApiKeyModal();
    flashStatus('live', 'API Key 已保存到本机');
  } catch (err) {
    if (hint) { hint.textContent = `保存失败：${err && err.message}`; hint.className = 'notice-hint'; hint.hidden = false; }
  } finally {
    if (btn) btn.disabled = false;
  }
}

// API Key 修改弹窗
function openApiKeyModal() {
  const mask = $('#apikey-mask');
  const modal = $('#apikey-modal');
  if (!mask || !modal) return;
  const input = $('#apikey-input-modal');
  if (input) input.value = '';
  if ($('#apikey-hint')) $('#apikey-hint').hidden = true;
  mask.hidden = false;
  modal.hidden = false;
  void modal.offsetWidth;
  mask.classList.add('open');
  modal.classList.add('open');
  if (input) { try { input.focus(); } catch (_err) { /* ignore */ } }
}
function closeApiKeyModal() {
  const mask = $('#apikey-mask');
  const modal = $('#apikey-modal');
  if (!mask || !modal) return;
  mask.classList.remove('open');
  modal.classList.remove('open');
  window.setTimeout(() => { mask.hidden = true; modal.hidden = true; }, 200);
}

// 勿扰模式弹窗：下拉里选档位，确定后提交到服务端
function openDndModal() {
  const mask = $('#dnd-mask');
  const modal = $('#dnd-modal');
  if (!mask || !modal) return;
  renderDndCard(lastDndState);      // 用当前已知状态把下拉/小时框回填好
  refreshDropdown('dnd-mode');
  mask.hidden = false;
  modal.hidden = false;
  void modal.offsetWidth;
  mask.classList.add('open');
  modal.classList.add('open');
}
function closeDndModal() {
  const mask = $('#dnd-mask');
  const modal = $('#dnd-modal');
  if (!mask || !modal) return;
  mask.classList.remove('open');
  modal.classList.remove('open');
  window.setTimeout(() => { mask.hidden = true; modal.hidden = true; }, 200);
}

// 修改设备名称弹窗：提交后进管理员审批队列（kind=rename）
function openRenameModal() {
  const mask = $('#rename-mask');
  const modal = $('#rename-modal');
  if (!mask || !modal) return;
  const input = $('#rename-input');
  if (input) input.value = deviceName && deviceName !== '—' ? String(deviceName) : '';
  const hint = $('#rename-hint');
  if (hint) {
    hint.textContent = '待管理员审核通过后生效';
    hint.className = 'modal-tip';
    hint.hidden = false;
  }
  if ($('#rename-submit')) $('#rename-submit').disabled = false;
  mask.hidden = false;
  modal.hidden = false;
  void modal.offsetWidth;
  mask.classList.add('open');
  modal.classList.add('open');
  if (input) { try { input.focus(); } catch (_err) { /* ignore */ } }
}
function closeRenameModal() {
  const mask = $('#rename-mask');
  const modal = $('#rename-modal');
  if (!mask || !modal) return;
  mask.classList.remove('open');
  modal.classList.remove('open');
  window.setTimeout(() => { mask.hidden = true; modal.hidden = true; }, 200);
}
async function submitRename() {
  const input = $('#rename-input');
  const hint = $('#rename-hint');
  const next = String((input && input.value) || '').trim();
  if (!next) {
    if (hint) { hint.textContent = '请填写新的设备名称'; hint.className = 'notice-hint'; hint.hidden = false; }
    return;
  }
  if (next === deviceName) {
    if (hint) { hint.textContent = '新名称和当前名称相同'; hint.className = 'notice-hint'; hint.hidden = false; }
    return;
  }
  // 点确定后直接关弹窗，提交在后台进行，失败用顶栏提示
  closeRenameModal();
  try {
    await window.netana.post('/api/device/rename', { name: next });
    flashStatus('live', '改名申请已提交，等待管理员审核');
  } catch (err) {
    flashStatus('error', `提交失败：${err && err.message}`);
  }
}

// ---------------------------------------------------------------------------
// 免责声明：内容全部来自安装包里的 notice.txt（主进程读文件 + 内容指纹）
//   - 首次启动（或 notice.txt 改过）弹一次，必须点「我已知晓」
//   - 设置页底部的「免责声明」可随时回看，此时只显示「关闭」
// ---------------------------------------------------------------------------
let noticeText = '';

function renderNoticeBody(text) {
  const body = $('#notice-body');
  if (!body) return;
  body.innerHTML = '';
  const lines = String(text || '').split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  if (!lines.length) {
    body.appendChild(el('p', null, '暂无内容'));
    return;
  }
  lines.forEach((line) => body.appendChild(el('p', null, line)));
}

// ---------------------------------------------------------------------------
// 溯源水印
// ---------------------------------------------------------------------------
// 手机拍屏挡不住（物理层面任何软件都挡不住），所以这里做的不是"阻止"，而是"可追责"：
// 整个窗口铺一层极淡的斜排文字，内容是**本机设备码 + 当天日期**。
// 图片一旦外流，把对比度拉高就能读出是谁的设备、哪天拍的。
// 每台终端第一次启动生成的设备码各不相同，所以水印天然唯一。
const WATERMARK_FILL = 'rgba(255, 255, 255, 0.055)';

function watermarkSvg(code, day) {
  // 平铺单元 360×200：文字旋转 -30°，一行密排
  const text = `${code}  ·  ${day}`;
  return '<svg xmlns="http://www.w3.org/2000/svg" width="360" height="200">' +
    '<text x="0" y="150" transform="rotate(-30 90 150)" ' +
    'font-family="-apple-system, BlinkMacSystemFont, \'PingFang SC\', \'Microsoft YaHei\', sans-serif" ' +
    `font-size="13" letter-spacing="0.6" fill="${WATERMARK_FILL}">${text}</text></svg>`;
}

function paintWatermark(code) {
  const layer = $('#watermark');
  if (!layer) return;
  const now = new Date();
  const day = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
  layer.style.backgroundImage = `url("data:image/svg+xml;charset=utf-8,${encodeURIComponent(watermarkSvg(code, day))}")`;
}

async function initWatermark() {
  if (!window.netana || !window.netana.settings) return;
  const layer = $('#watermark');
  if (!layer) return;
  let info = null;
  try {
    info = await window.netana.settings.get();
  } catch (_err) {
    return;                                  // 拿不到设置就不铺水印，不影响使用
  }
  // 管理员可以在设置里关掉水印（只有 SSH 模式允许；内网穿透由主进程强制开启）
  if ((info && info.watermark) === 'off') {
    if (initWatermark.timer) {              // 关掉时记得停掉跨天重绘，否则残留定时器会继续往图层里画
      window.clearInterval(initWatermark.timer);
      initWatermark.timer = null;
    }
    layer.style.backgroundImage = '';
    layer.hidden = true;
    return;
  }
  layer.hidden = false;
  const code = String((info && info.deviceCode) || '');
  if (!code) return;
  paintWatermark(code);
  // 跨天要换日期：每分钟刷新一次（只是重设同一张 SVG 的 data URI，开销可忽略）
  if (initWatermark.timer) window.clearInterval(initWatermark.timer);
  initWatermark.timer = window.setInterval(() => paintWatermark(code), 60 * 1000);
}

// ---------------------------------------------------------------------------
// 访问状态：未授权 / 被停用 / 已到期 → 只显示设置页；管理员多一个「授权管理」
// ---------------------------------------------------------------------------
// 真正拦在服务端（/api/me、/api/apply 对未授权设备开放，其余 403）；
// 这里负责把界面切成对应的形态，别让用户点进去才看到报错。
let accessState = 'ok';        // ok | unauthorized | suspended | expired
let deviceRole = 'member';
let deviceName = '';           // 设备名称（服务端 /api/me 的 name，改名需管理员审核）
let deviceExpireLabel = '—';
let deviceDaysLeft = null;     // null = 永久；数字 = 剩余天数（可为负，表示已过期）
let versionOutdated = false;   // 主进程收到 426 时置位：界面只剩「设置选项 + 设备码」
let serverBusy = false;        // 主进程收到 429「服务器繁忙」时置位，同样锁定界面（可自动恢复）
// 剩余天数 ≤ 7 天时，普通成员可以在「授权期限」里申请续期
const RENEW_WINDOW_DAYS = 7;
// 申请类型 → 管理端展示文字
const APPLY_KIND_LABEL = { access: '授权申请', resume: '停用恢复申请', renew: '续期申请', rename: '改名申请', migrate: '数据迁移申请' };
let applyEnabled = true;
let applyAutoClosed = null;    // 被系统自动关闭时是 {at, count, window}
let allSuspended = false;
let maintenanceStart = '';     // 系统维护窗口（'YYYY-MM-DD HH:MM'，空 = 未设置）
let maintenanceEnd = '';
let deviceSsh = false;         // 服务端在**同一次 /api/me 响应里**看到的传输方式（不读本地 settings，避免时序竞争）
let accessMemo = '';           // applyAccess 幂等键：状态没变就不重写导航/卡片显隐

const RESTRICTED_TEXT = {
  unauthorized: ['设备未授权', '本机还没被管理员放行。填写名称和原因提交申请，管理员批准后即可使用全部功能。'],
  suspended: ['设备停用', '管理员暂停了本机授权（可能是「一键停用」）。请联系管理员恢复。'],
  maintenance: ['系统维护', '系统于维护时间段内暂停使用，请稍后再试。'],
  expired: ['授权已到期', '授权期限已过。可以重新提交申请，或联系管理员延长。'],
};

let settingsPrefetched = false;   // 设置页数据是否已经预取过

// 首次授权状态拉回来之前主界面先隐藏（body.access-pending），回来后一步到位显示
let accessPendingTimer = null;
function clearAccessPending() {
  if (accessPendingTimer) {
    window.clearTimeout(accessPendingTimer);
    accessPendingTimer = null;
  }
  document.body.classList.remove('access-pending');
  maybeHideBootSplash();
}

async function loadAccess() {
  if (!window.netana || !window.netana.get) { clearAccessPending(); return false; }
  const lockedBefore = accessState !== 'ok';     // 用来判断"刚刚被放行"
  let me;
  try {
    me = await window.netana.get('/api/me');
  } catch (_err) {
    clearAccessPending();
    return false;            // 连不上（隧道还没就绪等）：保持当前界面，别误判成未授权
  }
  accessState = String((me && me.state) || 'ok');
  deviceRole = (me && me.role) === 'admin' ? 'admin' : 'member';
  deviceAdmin = !!(me && me.admin);          // 服务端判定的"有效管理员"
  // 传输方式：新服务端会在 /api/me 里回 ssh 字段，直接用它；
  // 老服务端没有这个字段（admin 只看角色），就退回本进程发这次请求时用的连接方式。
  if (me && typeof me.ssh === 'boolean') {
    deviceSsh = me.ssh;
  } else {
    try {
      const local = await window.netana.settings.get();
      deviceSsh = (local && local.connectionMode) === 'ssh';
    } catch (_err) {
      deviceSsh = false;
    }
  }
  deviceExpireLabel = String((me && me.expireLabel) || '—');
  deviceDaysLeft = (me && typeof me.daysLeft === 'number') ? me.daysLeft : null;
  deviceName = String((me && me.name) || '');
  if ($('#device-name') && currentPage === 'settings') {
    $('#device-name').value = deviceName || '—';
  }
  // 勿扰状态随时更新：顶部铃铛、设置页锁定通知开关都靠这里；同时更新「上次已知状态」缓存
  renderDndCard({
    active: !!(me && me.dndActive),
    until: String((me && me.dndUntil) || ''),
    remainMinutes: Number((me && me.dndRemainMinutes) || 0),
    mode: String((me && me.dndMode) || ''),
  });
  applyEnabled = me && me.applyEnabled !== false;
  applyAutoClosed = (me && me.applyAutoClosed) || null;
  allSuspended = !!(me && me.allSuspended);
  maintenanceStart = String((me && me.maintenanceStart) || '');
  maintenanceEnd = String((me && me.maintenanceEnd) || '');
  renderMaintRow();
  // 排查用：管理员入口不出现时，看这一行就知道是"角色不是管理员"还是"传输方式不是 SSH"
  console.log(`[access] state=${accessState} role=${deviceRole} admin=${deviceAdmin} ssh=${deviceSsh}`);
  applyAccess();
  // 提前把设置页要用的数据（终端档案 / 活跃日历）拉好缓存：
  // 这样用户第一次进「设置选项」时卡片直接是满的，不会再"先小后大、把下面的卡片顶下去"
  if (accessState === 'ok' && !settingsPrefetched) {
    settingsPrefetched = true;
    refreshProfileCard();
    refreshActiveCalendar();
  }
  // 刚从锁定态恢复（管理员放行 / 恢复 / 续期）：立刻拉一次数据，不用等下一个轮询周期
  if (lockedBefore && accessState === 'ok' && window.netana && window.netana.refresh) {
    window.netana.refresh();
  }
  clearAccessPending();
  return true;
}

// 授权状态轮询：被停用 / 移出名单 / 恢复，都在应用内生效，不用重启
const ACCESS_POLL_MS = 20000;
let accessTimer = null;

function startAccessWatch() {
  if (accessTimer) return;
  accessTimer = window.setInterval(() => {
    if (!window.netana || !window.netana.get) return;
    loadAccess();                  // 拉失败时内部会保持当前状态，不会误判成未授权
    checkServerVersion();          // 顺带复查服务端版本要求（管理员改 version.json 后当场生效）
  }, ACCESS_POLL_MS);
}

function applyAccess() {
  const restricted = accessState !== 'ok';
  // 版本过旧：服务端不接受这台终端的任何请求，界面退成"只留设置页 + 设备码"。
  // 和"未授权"不一样的是不显示申请表单——设备本身是授权过的，问题是软件版本。
  const outdated = versionOutdated;
  // 服务器繁忙（终端通道占满）：同样是锁定界面，但轮询不停，空出名额会自动解锁
  const busy = serverBusy;
  const locked = restricted || outdated || busy;
  // 管理员特权以服务端的判定为准（admin 已经包含「角色=管理员 + 状态正常 + 本次请求走 SSH 传输」），
  // 再叠加服务端同一次响应里的 ssh 字段兜底：万一服务端版本较老、admin 没带传输条件，
  // 也不能让内网穿透模式下露出管理入口。
  // 注意这两个值都只来自 /api/me，绝不读本地 settings——之前乘一个本地 sshMode 会和读盘竞争，导致入口闪现后又消失。
  const adminOn = deviceAdmin && deviceSsh;
  // 普通成员、有到期日、且剩余 ≤ 7 天（含已过期）才能申请续期
  const canRenew = !locked && deviceRole === 'member'
    && typeof deviceDaysLeft === 'number' && deviceDaysLeft <= RENEW_WINDOW_DAYS;
  // 幂等：状态没变就不重写 DOM。切页会触发一次重绘，重复写 style 会让侧栏入口气息不稳（闪现/消失）。
  const memo = [locked, outdated, busy, adminOn, deviceRole, deviceExpireLabel, applyEnabled, allSuspended, canRenew, accessState].join('|');
  if (memo === accessMemo) return;
  accessMemo = memo;
  // 「繁忙」不通知主进程停轮询：它得继续试，名额空出来才能自动解锁
  // 但「锁定」是完整状态（含繁忙 / 版本过旧）：锁定时主进程会把桌面小组件收掉
  if (window.netana && window.netana.setRestricted) window.netana.setRestricted(restricted || outdated, locked);

  // 导航：锁定（未授权/停用/到期/版本过旧）时只剩「设置选项」；任务监控、授权管理都要有效管理员
  document.querySelectorAll('.nav-btn').forEach((btn) => {
    const page = btn.dataset.page;
    let visible = true;
    if (locked) visible = page === 'settings';
    else if (page === 'monitor' || page === 'admins') visible = adminOn;
    btn.style.display = visible ? '' : 'none';
  });

  // 设置页按卡片切换（一列到底的布局）
  const show = (id, on) => { const node = $(`#${id}`); if (node) node.hidden = !on; };
  show('card-code', true);                            // 设备码：任何状态都显示
  show('card-devname', !locked);                      // 设备名称：锁定时收起（改名入口一起藏）
  show('card-device', !locked);                       // 终端档案：停用/未授权/到期等锁定态不显示
  show('card-calendar', !locked);                     // 活跃日历：锁定时收起
  // 申请表单：只有"未授权/停用/到期"才显示；版本过旧、系统维护时不显示（维护无需申请）
  show('card-apply', restricted && !outdated && accessState !== 'maintenance');
  // 连接方式只有管理员能选（普通成员固定内网穿透）
  show('card-conn', !locked && deviceRole === 'admin');
  // SSH 主机：独立卡片，只对管理员常显（不再跟着连接方式显隐）
  show('card-sshhost', !locked && deviceRole === 'admin');
  // 勿扰模式：锁定时收起
  show('card-dnd', !locked);
  // 授权期限：锁定时收起（申请 / 锁定提示已经由授权申请卡承担）
  show('card-expire', !locked);
  show('card-apikey', !locked);
  show('watermark-card', !locked && adminOn);
  // 系统维护：管理员可选时间段（窗口内普通成员被锁定）
  show('maint-card', !locked && adminOn);
  // 锁定态留不了留言（服务端也会拒绝），「关于」里的留言入口一起藏起来
  show('app-version-msg', !locked);
  // 数据迁移同理：锁定态先别提交迁移
  show('migrate-link', !locked);

  if (locked) {
    maybeShowMaintenance();
    if (!restricted) {
      // 版本过旧 / 服务器繁忙：设置页只留设备码（+ 内测群），别的什么都不给
      if ($('#renew-apply')) $('#renew-apply').disabled = true;
      if (currentPage !== 'settings') switchPage('settings');
      return;
    }
    $('#restricted-title').textContent = (RESTRICTED_TEXT[accessState] || RESTRICTED_TEXT.unauthorized)[0];
    // 申请入口关闭时按钮仍可点：点提交后弹窗说明「申请已关闭」的原因
    $('#apply-submit').disabled = false;
    if (currentPage !== 'settings') switchPage('settings');
    return;
  }

  if ($('#device-expire')) $('#device-expire').textContent = deviceExpireLabel;
  // 续期按钮就在期限输入框右边（和「复制」同理）：普通成员 + 剩余 ≤ 7 天（含已过期）才可按
  const renewBtn = $('#renew-apply');
  if (renewBtn) renewBtn.disabled = !canRenew;
  if (currentPage === 'monitor' && !adminOn) switchPage('dashboard');
  if (currentPage === 'admins' && !adminOn) switchPage('dashboard');
  maybeShowMaintenance();     // 解锁后把维护提示收掉（维护窗口结束自动恢复）
}

function openApplyResultModal(title, text) {
  const mask = $('#applymsg-mask');
  const modal = $('#applymsg-modal');
  if (!mask || !modal) return;
  if ($('#applymsg-title')) $('#applymsg-title').textContent = title || '提示';
  if ($('#applymsg-body')) $('#applymsg-body').textContent = text || '';
  mask.hidden = false;
  modal.hidden = false;
  void modal.offsetWidth;
  mask.classList.add('open');
  modal.classList.add('open');
}
function closeApplyResultModal() {
  const mask = $('#applymsg-mask');
  const modal = $('#applymsg-modal');
  if (!mask || !modal) return;
  mask.classList.remove('open');
  modal.classList.remove('open');
  window.setTimeout(() => { mask.hidden = true; modal.hidden = true; }, 200);
}

async function submitApply() {
  const name = String(($('#apply-name') && $('#apply-name').value) || '').trim();
  const reason = String(($('#apply-reason') && $('#apply-reason').value) || '').trim();
  // 申请通道已关闭：点提交时直接弹窗说明原因（不再在卡片里写一行小字）
  if (!applyEnabled) {
    openApplyResultModal(
      '申请已关闭',
      applyAutoClosed
        ? '当前无法提交授权申请：系统检测到异常申请量，已自动关闭申请入口。请确认操作后联系管理员重新开启，再提交申请。'
        : '当前无法提交授权申请：管理员已关闭申请入口。请稍后联系管理员开启后再提交。',
    );
    return;
  }
  if (!name) {
    openApplyResultModal('提示', '「名称」不能为空，请填写使用人或位置，方便管理员识别。');
    return;
  }
  const btn = $('#apply-submit');
  if (btn) btn.disabled = true;
  try {
    await window.netana.post('/api/apply', { name, reason });
    openApplyResultModal('申请已提交', '已提交授权申请，审批结果会以站内通知送达，请留意「通知中心」。');
    flashStatus('connecting', '授权申请已提交');
  } catch (err) {
    openApplyResultModal('提交失败', '提交失败：' + String((err && err.message) || '未知原因') + '。请检查网络或稍后重试。');
  } finally {
    if (btn) btn.disabled = false;
  }
}

// 续期申请：普通成员剩余 ≤ 7 天时出现；点按钮先弹窗填理由再提交（kind=renew）
function openRenewModal() {
  const mask = $('#renew-mask');
  const modal = $('#renew-modal');
  if (!mask || !modal) return;
  const input = $('#renew-reason');
  if (input) input.value = '';
  if ($('#renew-hint')) $('#renew-hint').hidden = true;
  if ($('#renew-submit')) $('#renew-submit').disabled = false;
  mask.hidden = false;
  modal.hidden = false;
  void modal.offsetWidth;
  mask.classList.add('open');
  modal.classList.add('open');
  if (input) { try { input.focus(); } catch (_err) { /* ignore */ } }
}
function closeRenewModal() {
  const mask = $('#renew-mask');
  const modal = $('#renew-modal');
  if (!mask || !modal) return;
  mask.classList.remove('open');
  modal.classList.remove('open');
  window.setTimeout(() => { mask.hidden = true; modal.hidden = true; }, 200);
}
async function submitRenewApply() {
  const btn = $('#renew-submit');
  const hint = $('#renew-hint');
  const reason = String(($('#renew-reason') || {}).value || '').trim();
  if (btn) btn.disabled = true;
  try {
    await window.netana.post('/api/apply', { kind: 'renew', reason });
    closeRenewModal();
    flashStatus('live', '续期申请已提交');
  } catch (err) {
    if (hint) {
      hint.textContent = `提交失败：${err && err.message ? err.message : '未知原因'}`;
      hint.className = 'notice-hint';
      hint.hidden = false;
    }
  } finally {
    if (btn) btn.disabled = false;
  }
}

// ---- 称号后缀：设置页「更换后缀」行点开弹窗输入 ----
function openSuffixModal() {
  const mask = $('#suffix-mask');
  const modal = $('#suffix-modal');
  if (!mask || !modal) return;
  const input = $('#suffix-input');
  const current = profileActivity && profileActivity.titleSuffix ? String(profileActivity.titleSuffix) : '';
  if (input) input.value = current;
  const hint = $('#suffix-hint');
  if (hint) hint.hidden = true;
  if ($('#suffix-submit')) $('#suffix-submit').disabled = false;
  mask.hidden = false;
  modal.hidden = false;
  void modal.offsetWidth;
  mask.classList.add('open');
  modal.classList.add('open');
  if (input) {
    try { input.focus(); input.select(); } catch (_err) { /* ignore */ }
  }
}
function closeSuffixModal() {
  const mask = $('#suffix-mask');
  const modal = $('#suffix-modal');
  if (!mask || !modal) return;
  mask.classList.remove('open');
  modal.classList.remove('open');
  window.setTimeout(() => { mask.hidden = true; modal.hidden = true; }, 200);
}
async function submitSuffix() {
  const btn = $('#suffix-submit');
  const hint = $('#suffix-hint');
  const input = $('#suffix-input');
  const text = String((input && input.value) || '').trim();
  if (btn) btn.disabled = true;
  try {
    await window.netana.post('/api/activity/suffix', { suffix: text });
    closeSuffixModal();
    flashStatus('live', '称号后缀已保存');
    refreshProfileCard();
  } catch (err) {
    if (hint) {
      hint.textContent = `保存失败：${err && err.message ? err.message : '未知原因'}`;
      hint.className = 'notice-hint';
      hint.hidden = false;
    }
  } finally {
    if (btn) btn.disabled = false;
  }
}

// ---------------------------------------------------------------------------
// 授权管理（仅管理员 + SSH 连接模式）
// ---------------------------------------------------------------------------
function adminCell(row, text, className) {
  const td = el('td', className || null, text);
  row.appendChild(td);
  return td;
}

function adminButton(label, onClick, title) {
  const btn = el('button', 'btn admin-btn-sm', label);
  btn.type = 'button';
  if (title) btn.title = title;
  btn.addEventListener('click', onClick);
  return btn;
}

// ---- 数据迁移：设置页「数据迁移」行点开弹窗，填目标设备 + 理由，管理员审核后生效 ----
function openMigrateModal() {
  const mask = $('#migrate-mask');
  const modal = $('#migrate-modal');
  if (!mask || !modal) return;
  if ($('#migrate-target')) $('#migrate-target').value = '';
  if ($('#migrate-reason')) $('#migrate-reason').value = '';
  if ($('#migrate-hint')) $('#migrate-hint').hidden = true;
  if ($('#migrate-submit')) $('#migrate-submit').disabled = false;
  mask.hidden = false;
  modal.hidden = false;
  void modal.offsetWidth;
  mask.classList.add('open');
  modal.classList.add('open');
  const target = $('#migrate-target');
  if (target) { try { target.focus(); } catch (_err) { /* ignore */ } }
}
function closeMigrateModal() {
  const mask = $('#migrate-mask');
  const modal = $('#migrate-modal');
  if (!mask || !modal) return;
  mask.classList.remove('open');
  modal.classList.remove('open');
  window.setTimeout(() => { mask.hidden = true; modal.hidden = true; }, 200);
}
function showMigrateHint(text) {
  const hint = $('#migrate-hint');
  if (!hint) return;
  hint.textContent = text;
  hint.className = 'notice-hint';
  hint.hidden = false;
}
async function submitMigrate() {
  const target = String(($('#migrate-target') || {}).value || '').trim();
  const reason = String(($('#migrate-reason') || {}).value || '').trim();
  if (!target) { showMigrateHint('请输入目标设备的设备码'); return; }
  if (!reason) { showMigrateHint('请填写迁移理由'); return; }
  const btn = $('#migrate-submit');
  if (btn) btn.disabled = true;
  try {
    await window.netana.post('/api/apply', { kind: 'migrate', target, reason });
    closeMigrateModal();
    flashStatus('live', '数据迁移申请已提交');
  } catch (err) {
    showMigrateHint(`提交失败：${err && err.message ? err.message : '未知原因'}`);
  } finally {
    if (btn) btn.disabled = false;
  }
}

// ---- 系统维护：管理员选时间段；窗口内普通成员被锁定，锁定态弹「系统维护」提示 ----
let maintenanceNoticeShown = false;
let maintDraftStart = '';       // 弹窗里的草稿（取消不影响已保存值）
let maintDraftEnd = '';
let maintPickField = '';        // 'start' | 'end'：时间选择器当前编辑的字段
let maintCursor = null;         // { y, m }：选择器当前显示的月份（m 从 0 开始）
let maintPickDate = null;       // { y, m, d }：选择器里选中的日期

function maintFormatValue(value) {
  // 'YYYY-MM-DD HH:MM' → 'YYYY.MM.DD HH:MM'
  const match = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2})$/.exec(String(value || ''));
  return match ? `${match[1]}.${match[2]}.${match[3]} ${match[4]}:${match[5]}` : '';
}

function maintParts(value) {
  const match = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2})$/.exec(String(value || ''));
  if (!match) return null;
  return { y: Number(match[1]), m: Number(match[2]) - 1, d: Number(match[3]), hh: match[4], mm: match[5] };
}

// 时间字段：有值显示时间，没值显示「待设定」
function renderMaintField(id, value) {
  const btn = document.getElementById(id);
  if (!btn) return;
  btn.textContent = '';
  const label = maintFormatValue(value);
  if (label) btn.textContent = label;
  else btn.appendChild(el('span', 'maint-empty', '待设定'));
}

function renderMaintRow() {
  const node = $('#maint-current');
  if (!node) return;
  const start = maintFormatValue(maintenanceStart);
  const end = maintFormatValue(maintenanceEnd);
  node.textContent = start && end ? `${start} ~ ${end}` : '未设置';
}

function pad2(value) {
  return String(value).padStart(2, '0');
}

// 把选择器里的日期 + 时间写回草稿和字段显示
function commitMaintPick() {
  if (!maintPickDate) return;
  const hourInput = $('#maint-hour');
  const minuteInput = $('#maint-minute');
  let hour = Number.parseInt((hourInput && hourInput.value) || '0', 10);
  let minute = Number.parseInt((minuteInput && minuteInput.value) || '0', 10);
  if (!Number.isFinite(hour)) hour = 0;
  if (!Number.isFinite(minute)) minute = 0;
  hour = Math.max(0, Math.min(23, hour));
  minute = Math.max(0, Math.min(59, minute));
  if (hourInput) hourInput.value = pad2(hour);
  if (minuteInput) minuteInput.value = pad2(minute);
  const value = `${maintPickDate.y}-${pad2(maintPickDate.m + 1)}-${pad2(maintPickDate.d)} ${pad2(hour)}:${pad2(minute)}`;
  if (maintPickField === 'start') {
    maintDraftStart = value;
    renderMaintField('maint-start', value);
  } else {
    maintDraftEnd = value;
    renderMaintField('maint-end', value);
  }
  renderMaintCalendar();
}

function renderMaintCalendar() {
  const days = $('#maint-days');
  if (!days || !maintCursor) return;
  const monthLabel = $('#maint-month-label');
  if (monthLabel) monthLabel.textContent = `${maintCursor.y} 年 ${maintCursor.m + 1} 月`;
  days.innerHTML = '';
  const firstWeekday = new Date(maintCursor.y, maintCursor.m, 1).getDay();   // 0 = 周日
  const totalDays = new Date(maintCursor.y, maintCursor.m + 1, 0).getDate();
  const prevDays = new Date(maintCursor.y, maintCursor.m, 0).getDate();
  for (let i = 0; i < 42; i += 1) {
    const other = i < firstWeekday || i >= firstWeekday + totalDays;
    let day;
    if (i < firstWeekday) day = prevDays - firstWeekday + i + 1;
    else if (i >= firstWeekday + totalDays) day = i - firstWeekday - totalDays + 1;
    else day = i - firstWeekday + 1;
    const btn = el('button', 'maint-day' + (other ? ' is-other' : ''), String(day));
    btn.type = 'button';
    if (!other && maintPickDate
        && maintPickDate.y === maintCursor.y
        && maintPickDate.m === maintCursor.m
        && maintPickDate.d === day) {
      btn.classList.add('is-selected');
    }
    btn.addEventListener('click', () => {
      if (other) return;
      maintPickDate = { y: maintCursor.y, m: maintCursor.m, d: day };
      commitMaintPick();
    });
    days.appendChild(btn);
  }
}

function hideMaintPicker() {
  const picker = $('#maint-picker');
  if (!picker) return;
  picker.hidden = true;
  maintPickField = '';
}

function openMaintPicker(field) {
  const picker = $('#maint-picker');
  const btn = document.getElementById(field === 'start' ? 'maint-start' : 'maint-end');
  if (!picker || !btn) return;
  if (maintPickField === field && !picker.hidden) { hideMaintPicker(); return; }
  const draft = field === 'start' ? maintDraftStart : maintDraftEnd;
  const now = new Date();
  const parts = maintParts(draft) || { y: now.getFullYear(), m: now.getMonth(), d: now.getDate(), hh: '00', mm: '00' };
  maintPickField = field;
  maintPickDate = { y: parts.y, m: parts.m, d: parts.d };
  maintCursor = { y: parts.y, m: parts.m };
  const hourInput = $('#maint-hour');
  const minuteInput = $('#maint-minute');
  if (hourInput) hourInput.value = parts.hh;
  if (minuteInput) minuteInput.value = parts.mm;
  picker.hidden = false;
  renderMaintCalendar();
  // 按字段位置摆放（空间不足时翻到上方）
  const rect = btn.getBoundingClientRect();
  const width = picker.offsetWidth;
  const height = picker.offsetHeight;
  let left = Math.max(8, Math.min(rect.left, window.innerWidth - width - 8));
  let top = rect.bottom + 6;
  if (top + height > window.innerHeight - 8) top = Math.max(8, rect.top - height - 6);
  picker.style.left = `${Math.round(left)}px`;
  picker.style.top = `${Math.round(top)}px`;
}

function openMaintModal() {
  const mask = $('#maint-mask');
  const modal = $('#maint-modal');
  if (!mask || !modal) return;
  maintDraftStart = maintenanceStart;
  maintDraftEnd = maintenanceEnd;
  renderMaintField('maint-start', maintDraftStart);
  renderMaintField('maint-end', maintDraftEnd);
  hideMaintPicker();
  if ($('#maint-hint')) $('#maint-hint').hidden = true;
  if ($('#maint-submit')) $('#maint-submit').disabled = false;
  mask.hidden = false;
  modal.hidden = false;
  void modal.offsetWidth;
  mask.classList.add('open');
  modal.classList.add('open');
}
function closeMaintModal() {
  const mask = $('#maint-mask');
  const modal = $('#maint-modal');
  if (!mask || !modal) return;
  hideMaintPicker();
  mask.classList.remove('open');
  modal.classList.remove('open');
  window.setTimeout(() => { mask.hidden = true; modal.hidden = true; }, 200);
}
function showMaintHint(text) {
  const hint = $('#maint-hint');
  if (!hint) return;
  hint.textContent = text;
  hint.className = 'notice-hint';
  hint.hidden = false;
}
async function saveMaintenance(startText, endText) {
  const btn = $('#maint-submit');
  if (btn) btn.disabled = true;
  try {
    const res = await window.netana.post('/api/admin/settings', {
      maintenanceStart: startText,
      maintenanceEnd: endText,
    });
    const settings = (res && res.settings) || {};
    maintenanceStart = String(settings.maintenanceStart || startText || '');
    maintenanceEnd = String(settings.maintenanceEnd || endText || '');
    renderMaintRow();
    closeMaintModal();
    flashStatus('live', maintenanceStart ? '维护时间已保存' : '维护已清除');
    loadAccess();
  } catch (err) {
    showMaintHint(`保存失败：${err && err.message ? err.message : '未知原因'}`);
  } finally {
    if (btn) btn.disabled = false;
  }
}
function submitMaint() {
  if (!maintDraftStart || !maintDraftEnd) { showMaintHint('请选择维护的开始和结束时间'); return; }
  if (maintDraftStart >= maintDraftEnd) { showMaintHint('结束时间必须晚于开始时间'); return; }
  saveMaintenance(maintDraftStart, maintDraftEnd);
}
function clearMaint() {
  saveMaintenance('', '');
}

function maybeShowMaintenance() {
  const mask = $('#maintenance-mask');
  const modal = $('#maintenance-modal');
  if (!mask || !modal) return;
  if (accessState === 'maintenance') {
    if (maintenanceNoticeShown) return;
    maintenanceNoticeShown = true;
    const text = $('#maintenance-text');
    if (text) {
      const start = maintFormatValue(maintenanceStart) || '—';
      const end = maintFormatValue(maintenanceEnd) || '—';
      text.textContent = `系统于 ${start} ~ ${end} 进行维护，终端暂停使用。`;
    }
    mask.hidden = false;
    modal.hidden = false;
    void modal.offsetWidth;
    mask.classList.add('open');
    modal.classList.add('open');
    return;
  }
  closeMaintenanceNotice();
}
function closeMaintenanceNotice() {
  const mask = $('#maintenance-mask');
  const modal = $('#maintenance-modal');
  if (!mask || !modal) return;
  maintenanceNoticeShown = false;
  mask.classList.remove('open');
  modal.classList.remove('open');
  window.setTimeout(() => { mask.hidden = true; modal.hidden = true; }, 200);
}

// 单台设备的所有操作都收进这一个右侧栏：重命名 / 身份 / 续期 / 停用 / 移除
let adminDeviceItem = null;

// 管理员的授权天数只能是永久：天数输入框直接锁掉（服务端也会拒绝）
function syncAdminDaysLock(role, input, normalPlaceholder) {
  if (!input) return;
  const adminRole = role === 'admin';
  input.disabled = adminRole;
  if (adminRole) input.value = '';
  input.placeholder = adminRole ? '管理员固定永久' : (normalPlaceholder || '留空不改，0 = 永久');
}

function openAdminDeviceDrawer(item, isSelf) {
  adminDeviceItem = { ...item, isSelf: !!isSelf };
  if ($('#admin-dev-code')) $('#admin-dev-code').textContent = item.code || '';
  if ($('#admin-dev-name')) $('#admin-dev-name').value = item.name || '';
  if ($('#admin-dev-note')) $('#admin-dev-note').value = item.note || '';
  if ($('#admin-dev-role')) {
    $('#admin-dev-role').value = item.role === 'admin' ? 'admin' : 'member';
    refreshDropdown('admin-dev-role');
    // 自己这台不能降级（服务端也会拦），直接把下拉锁掉
    const sel = $('#admin-dev-role');
    const trigger = (sel.closest('.dd') && sel.closest('.dd').querySelector('.dd-trigger')) || sel.previousElementSibling;
    if (trigger) {
      trigger.disabled = !!isSelf;
      trigger.style.opacity = isSelf ? '0.45' : '';
      trigger.title = isSelf ? '不能修改自己的身份' : '';
    }
  }
  if ($('#admin-dev-days')) {
    $('#admin-dev-days').value = '';
    syncAdminDaysLock(item.role === 'admin' ? 'admin' : 'member', $('#admin-dev-days'));
  }
  renderAdminDeviceState();
  if ($('#admin-dev-save')) $('#admin-dev-save').disabled = false;
  openSideDrawer('admin-dev');
  if ($('#admin-dev-name')) $('#admin-dev-name').focus();
}

function renderAdminDeviceState() {
  const item = adminDeviceItem || {};
  const tag = $('#admin-dev-status');
  if (tag) {
    const text = item.status === 'suspended' ? '停用' : (item.status === 'expired' ? '过期' : '正常');
    tag.className = 'admin-tag ' + (item.status === 'active' ? 'on' : 'bad');
    tag.textContent = text;
  }
  const toggle = $('#admin-dev-toggle');
  if (toggle) {
    toggle.textContent = item.status === 'suspended' ? '恢复' : '停用';
    toggle.disabled = !!item.isSelf;
    toggle.removeAttribute('title');
  }
  const remove = $('#admin-dev-remove');
  if (remove) {
    remove.disabled = !!item.isSelf;
    remove.removeAttribute('title');
  }
}

// 保存：名称（重命名）+ 身份 + 有效天数 + 备注，只提交真正改过的那几项
async function adminSaveDevice() {
  const item = adminDeviceItem;
  if (!item) return;
  const name = String(($('#admin-dev-name') && $('#admin-dev-name').value) || '').trim();
  const role = ($('#admin-dev-role') && $('#admin-dev-role').value) || 'member';
  const rawDays = String(($('#admin-dev-days') && $('#admin-dev-days').value) || '').trim();
  const note = String(($('#admin-dev-note') && $('#admin-dev-note').value) || '').trim();
  const body = { action: 'update', code: item.code };
  let changed = false;
  if (name && name !== (item.name || '')) { body.name = name; changed = true; }
  if (role !== (item.role === 'admin' ? 'admin' : 'member')) { body.role = role; changed = true; }
  if (note !== String(item.note || '')) { body.note = note; changed = true; }
  // 管理员（含刚升上来的）期限固定永久：天数一律不提交
  if (rawDays !== '' && role !== 'admin') {
    const days = Number(rawDays);
    if (!Number.isFinite(days) || days < 0) { flashStatus('error', '天数要填 0 或正整数'); return; }
    body.days = days;
    changed = true;
  }
  if (!changed) { closeSideDrawer('admin-dev'); return; }
  const save = $('#admin-dev-save');
  if (save) save.disabled = true;
  try {
    await window.netana.post('/api/admin/device', body);
    flashStatus('live', '已保存');
    closeSideDrawer('admin-dev');
    await loadAdminPage();
  } catch (err) {
    flashStatus('error', `保存失败：${err.message}`);
  } finally {
    if (save) save.disabled = false;
  }
}

async function adminToggleDevice() {
  const item = adminDeviceItem;
  if (!item || item.isSelf) return;
  const next = item.status === 'suspended' ? 'active' : 'suspended';
  const btn = $('#admin-dev-toggle');
  if (btn) btn.disabled = true;
  try {
    await window.netana.post('/api/admin/device', { action: 'update', code: item.code, status: next });
    item.status = next;
    renderAdminDeviceState();
    flashStatus('live', next === 'suspended' ? '已停用这台设备' : '已恢复这台设备');
    await loadAdminPage();
  } catch (err) {
    flashStatus('error', `操作失败：${err.message}`);
    renderAdminDeviceState();
  }
}

async function adminRemoveDevice() {
  const item = adminDeviceItem;
  if (!item || item.isSelf) return;
  const btn = $('#admin-dev-remove');
  if (btn) btn.disabled = true;
  try {
    await window.netana.post('/api/admin/device', { action: 'remove', code: item.code });
    flashStatus('live', '已移除');
    closeSideDrawer('admin-dev');
    await loadAdminPage();
  } catch (err) {
    flashStatus('error', `移除失败：${err.message}`);
    renderAdminDeviceState();
  }
}

function renderAdminDevices(devices, selfCode) {
  const box = $('#admin-device-rows');
  if (!box) return;
  box.innerHTML = '';
  if (!devices.length) {
    box.appendChild(el('tr', null)).appendChild(el('td', 'empty', '还没有授权任何设备'));
    box.querySelector('td.empty').setAttribute('colspan', '9');
    return;
  }
  devices.forEach((item) => {
    const row = el('tr');
    // 名称单独一列（过长省略号，点「管理」照常能看全名）
    const nameCell = el('td');
    const nameNode = el('div', 'admin-cell-name', item.name || '未命名');
    nameCell.appendChild(nameNode);
    // 管理员备注：只给自己记人用，挂在名称下面一行
    if (item.note) nameCell.appendChild(el('div', 'admin-cell-note', item.note));
    // 在线时长不做任何悬停提示（自定义气泡和系统原生 title 全不要）
    row.appendChild(nameCell);

    // 称号单独一列：按称号颜色着色；没有称号显示 —
    const titleCell = el('td');
    if (item.title) {
      // 授权管理只显示称号本身，不拼自定义后缀
      const titleTag = el('span', 'admin-cell-title', item.title);
      if (item.titleColor) titleTag.style.color = item.titleColor;
      titleCell.appendChild(titleTag);
    } else {
      titleCell.appendChild(el('span', 'admin-tag off', '—'));
    }
    row.appendChild(titleCell);

    // 设备码列
    const codeCell = el('td', 'code');
    const codeDiv = el('div', 'admin-cell-code', String(item.code || ''));
    codeDiv.title = String(item.code || '');
    codeCell.appendChild(codeDiv);
    row.appendChild(codeCell);

    const roleCell = el('td');
    const roleTag = el('span', `admin-tag ${item.role === 'admin' ? 'admin' : 'member'}`, item.role === 'admin' ? '管理员' : '普通成员');
    roleCell.appendChild(roleTag);
    row.appendChild(roleCell);

    const expireCell = el('td');
    const expireClass = item.status === 'expired' ? 'bad' : (item.daysLeft !== null && item.daysLeft <= 7 ? 'warn' : 'off');
    expireCell.appendChild(el('span', `admin-tag ${expireClass}`, item.expireLabel || '永久'));
    row.appendChild(expireCell);

    const onlineCell = el('td');
    // 「在线 / 上次在线」只认**前台**：窗口开着且是活动窗口才算在线。
    // 后台常驻的 60 秒轮询也会刷新"最后活动时间"，拿它显示会永远像刚用过，
    // 所以这里一律用 uiLastSeen（用户真的打开过界面的时间）。
    const idleDays = deviceUiIdleDays(item);
    const onlineText = item.uiOpen
      ? '在线'
      : (idleDays === null ? '从未上线' : (idleDays === 0 ? '24小时内' : `${idleDays} 天前`));
    // 超过 INACTIVE_DAYS（7）天没打开过（含从没打开）：这一格直接变黄。
    const stale = idleDays === null || idleDays > INACTIVE_DAYS_UI;
    const onlineClass = item.uiOpen ? 'on' : (stale ? 'warn' : 'off');
    const onlineTag = el('span', `admin-tag ${onlineClass}`, onlineText);
    onlineTag.title = item.uiLastSeen
      ? `上次在线 ${item.uiLastSeen}${stale ? `（已 ${idleDays === null ? '从未上线' : `${idleDays} 天`}）` : ''}`
      : '从未上线';
    onlineCell.appendChild(onlineTag);
    row.appendChild(onlineCell);

    // 版本列：终端上报的客户端版本号，标签固定宽度，「—」和「0.3.0」看着一样宽
    const versionCell = el('td');
    const ver = String(item.appVersion || '');
    const verTag = el('span', 'admin-tag admin-version-tag off', ver || '—');
    versionCell.appendChild(verTag);
    row.appendChild(versionCell);

    const statusText = item.status === 'suspended' ? '停用' : (item.status === 'expired' ? '过期' : '正常');
    const statusClass = item.status === 'active' ? 'on' : 'bad';
    const statusCell = el('td', 'admin-status-cell');
    // 标签放在单元格内部的 flex 容器里：不要把 td 本身改成 flex，
    // 否则表格单元格的行高/基线会被打乱（看着就是"行距不对"）
    const tagRow = el('div', 'admin-tag-row');
    tagRow.appendChild(el('span', `admin-tag ${statusClass}`, statusText));
    statusCell.appendChild(tagRow);
    row.appendChild(statusCell);

    const ops = el('td', 'admin-ops');
    const isSelf = item.code === selfCode;
    // 一台设备两个入口：「管理」改配置，「日志」看它和服务器来往过什么
    // 按钮放进单元格内部的 flex 容器（td 不能直接设 flex，会打乱行高）
    const opsRow = el('div', 'admin-ops-row');
    opsRow.appendChild(adminButton('管理', () => openAdminDeviceDrawer(item, isSelf)));
    opsRow.appendChild(adminButton('日志', () => openAdminLogDrawer(item)));
    ops.appendChild(opsRow);
    row.appendChild(ops);
    box.appendChild(row);
  });
}

let adminAutoTimer = null;   // 授权管理页的定时刷新（设备状态在别处变化时能及时更新）


// ---------------------------------------------------------------------------
// 通知推送（管理员）：公告存在服务器，终端拉到后弹独立窗口。
// 公告内容是「模块」拼的：文字 / 输入（填空）/ 选择（单选、多选），
// 交互模块可以设必填，终端没填完不许关窗；管理员能看每台的已读 / 已回答状态。
// ---------------------------------------------------------------------------
let adminNoticeDevices = [];
let adminSelfCode = '';          // 本机设备码：通知不推给自己
let noticeBlocks = [];           // 编辑器里的模块草稿
let noticeStatusId = '';         // 正在看状态的公告

async function openNoticeDrawer() {
  openSideDrawer('admin-notice');
  showNoticeStatus('');
  showNoticeEditor(false);
  await loadNoticeHistory();
}

function noticeBlockDefault(type) {
  if (type === 'text') return { type: 'text', text: '' };
  if (type === 'input') return { type: 'input', label: '', placeholder: '', required: true };
  return { type: 'choice', label: '', options: ['', ''], multiple: false, required: true };
}

function showNoticeEditor(on) {
  const history = $('#admin-notice-history');
  const editor = $('#admin-notice-editor');
  const send = $('#admin-notice-send');
  const fresh = $('#admin-notice-new');
  if (on) showNoticeStatus('');
  if (history) history.hidden = !!on;
  if (editor) editor.hidden = !on;
  if (send) send.hidden = !on;
  if (fresh) fresh.hidden = !!on;
  if (on) {
    const title = $('#admin-notice-title');
    if (title) title.value = '';
    noticeTip('', '');                     // 每次新建先清掉上一条提示
    // 打开编辑器先给一段文字模块，纯通知也能直接发
    noticeBlocks = [noticeBlockDefault('text')];
    renderNoticeBlocks();
    const all = $('#admin-notice-all');
    if (all) all.checked = true;
    const force = $('#admin-notice-force');
    if (force) force.checked = false;      // 强制通知默认不勾，避免误发
    renderNoticeTargets(true);
  }
}

// 一个模块的编辑卡片
function noticeBlockCard(block, index) {
  const card = el('div', 'nb-card');
  card.dataset.index = String(index);

  const head = el('div', 'nb-head');
  const names = { text: '文字', input: '输入', choice: '选择' };
  head.appendChild(el('span', 'nb-type', `${index + 1}. ${names[block.type] || block.type}`));
  head.appendChild(el('span', 'nb-spacer'));

  if (block.type !== 'text') {
    const req = el('label', 'nb-req');
    const box = document.createElement('input');
    box.type = 'checkbox';
    box.checked = !!block.required;
    box.addEventListener('change', () => { block.required = box.checked; });
    req.appendChild(box);
    req.appendChild(el('span', null, '必填'));
    head.appendChild(req);
  }

  const up = el('button', null, '↑');
  up.type = 'button';
  up.disabled = index === 0;
  up.addEventListener('click', () => moveNoticeBlock(index, -1));
  head.appendChild(up);

  const down = el('button', null, '↓');
  down.type = 'button';
  down.disabled = index === noticeBlocks.length - 1;
  down.addEventListener('click', () => moveNoticeBlock(index, 1));
  head.appendChild(down);

  const del = el('button', null, '删除');
  del.type = 'button';
  del.addEventListener('click', () => {
    noticeBlocks.splice(index, 1);
    renderNoticeBlocks();
  });
  head.appendChild(del);
  card.appendChild(head);

  if (block.type === 'text') {
    const area = document.createElement('textarea');
    area.className = 'nb-field';
    area.rows = 3;
    area.maxLength = 2000;
    area.placeholder = '要展示给用户的一段文字';
    area.value = block.text || '';
    area.addEventListener('input', () => { block.text = area.value; });
    card.appendChild(area);
    return card;
  }

  const label = document.createElement('input');
  label.type = 'text';
  label.className = 'nb-field';
  label.maxLength = 60;
  label.placeholder = block.type === 'input' ? '题干（例如：你的联系电话）' : '题干（例如：你能参加吗）';
  label.value = block.label || '';
  label.addEventListener('input', () => { block.label = label.value; });
  card.appendChild(label);

  if (block.type === 'input') {
    const hint = document.createElement('input');
    hint.type = 'text';
    hint.className = 'nb-field';
    hint.maxLength = 60;
    hint.placeholder = '输入框提示文字（选填）';
    hint.value = block.placeholder || '';
    hint.addEventListener('input', () => { block.placeholder = hint.value; });
    card.appendChild(hint);
    return card;
  }

  // 选择：选项一行一个，可以增删
  const options = el('div', 'nb-options');
  (block.options || []).forEach((option, optIndex) => {
    const row = el('div', 'nb-opt-row');
    const input = document.createElement('input');
    input.type = 'text';
    input.className = 'nb-field';
    input.maxLength = 60;
    input.placeholder = `选项 ${optIndex + 1}`;
    input.value = option || '';
    input.addEventListener('input', () => { block.options[optIndex] = input.value; });
    row.appendChild(input);
    const btn = el('button', null, '删除');
    btn.type = 'button';
    btn.addEventListener('click', () => {
      block.options.splice(optIndex, 1);
      renderNoticeBlocks();
    });
    row.appendChild(btn);
    options.appendChild(row);
  });
  card.appendChild(options);

  const foot = el('div', 'nb-head');
  const addOption = el('button', null, '添加选项');
  addOption.type = 'button';
  addOption.addEventListener('click', () => {
    block.options = block.options || [];
    block.options.push('');
    renderNoticeBlocks();
  });
  foot.appendChild(addOption);
  foot.appendChild(el('span', 'nb-spacer'));
  const multi = el('label', 'nb-multi');
  const multiBox = document.createElement('input');
  multiBox.type = 'checkbox';
  multiBox.checked = !!block.multiple;
  multiBox.addEventListener('change', () => { block.multiple = multiBox.checked; });
  multi.appendChild(multiBox);
  multi.appendChild(el('span', null, '多选'));
  foot.appendChild(multi);
  card.appendChild(foot);
  return card;
}

function renderNoticeBlocks() {
  const box = $('#admin-notice-blocks');
  if (!box) return;
  box.innerHTML = '';
  if (!noticeBlocks.length) {
    box.appendChild(el('div', 'admin-log-hint', '还没有内容模块，用上面「文字 / 输入 / 选择」添加'));
    return;
  }
  noticeBlocks.forEach((block, index) => {
    box.appendChild(noticeBlockCard(block, index));
  });
}

function moveNoticeBlock(index, delta) {
  const target = index + delta;
  if (target < 0 || target >= noticeBlocks.length) return;
  const [item] = noticeBlocks.splice(index, 1);
  noticeBlocks.splice(target, 0, item);
  renderNoticeBlocks();
}

function noticeTargetBoxes() {
  return [...document.querySelectorAll('#admin-notice-targets input[type="checkbox"]')];
}

function renderNoticeTargets(selectAll) {
  const box = $('#admin-notice-targets');
  if (!box) return;
  box.innerHTML = '';
  // 通知不推给自己：当前这台管理员设备不出现在收件人里
  const self = String(adminSelfCode || '').toLowerCase();
  const list = adminNoticeDevices.filter((dev) => String(dev.code || '').toLowerCase() !== self);
  if (!list.length) {
    box.appendChild(el('div', 'admin-log-hint', '没有可发送的设备'));
    return;
  }
  list.forEach((dev) => {
    const label = el('label');
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.value = dev.code;
    cb.checked = !!selectAll;
    cb.addEventListener('change', syncNoticeAllState);
    label.appendChild(cb);
    label.appendChild(el('span', null, dev.name || dev.code.slice(0, 8)));
    box.appendChild(label);
  });
}

function syncNoticeAllState() {
  const all = $('#admin-notice-all');
  const boxes = noticeTargetBoxes();
  if (!all || !boxes.length) return;
  all.checked = boxes.every((b) => b.checked);
}

// 历史列表：每条显示「已读 / 已回答」，还能点「状态」看逐台明细
async function loadNoticeHistory() {
  const list = $('#admin-notice-list');
  if (!list) return;
  try {
    const res = await window.netana.get('/api/admin/notices');
    const items = (res && res.items) || [];
    list.innerHTML = '';
    if (!items.length) {
      list.appendChild(el('div', 'admin-log-hint', '还没有发送过通知'));
      return;
    }
    items.forEach((item) => {
      const card = el('div', 'admin-notice-item');
      const head = el('div', 'admin-notice-head');
      head.appendChild(el('h4', null, item.title || '(无标题)'));
      const stat = el('button', 'admin-notice-del', '状态');
      stat.type = 'button';
      stat.addEventListener('click', () => openNoticeStatus(item.id));
      head.appendChild(stat);
      const del = el('button', 'admin-notice-del', '删除');
      del.type = 'button';
      del.addEventListener('click', () => removeNotice(item.id, del));
      head.appendChild(del);
      card.appendChild(head);
      const summary = (item.blocks || [])
        .filter((b) => b && b.type === 'text')
        .map((b) => b.text)
        .join(' ')
        .slice(0, 80);
      card.appendChild(el('div', 'meta', `${item.at || ''} · 发给 ${item.targets} 台`));
      card.appendChild(el('div', 'admin-notice-stat',
        item.interactive
          ? `已读 ${item.reads}/${item.targets} · 已回答 ${item.answers}/${item.targets}`
          : `已读 ${item.reads}/${item.targets}`));
      if (summary) card.appendChild(el('div', 'text', summary));
      list.appendChild(card);
    });
  } catch (err) {
    list.innerHTML = '';
    list.appendChild(el('div', 'admin-log-hint', `加载失败：${err.message}`));
  }
}

function showNoticeStatus(id) {
  noticeStatusId = String(id || '');
  const history = $('#admin-notice-history');
  const status = $('#admin-notice-status');
  const editor = $('#admin-notice-editor');
  if (!status) return;
  const open = !!noticeStatusId;
  status.hidden = !open;
  if (open) {
    // 看状态：历史列表和编辑器都让位
    if (history) history.hidden = true;
    if (editor) editor.hidden = true;
  } else {
    // 点「返回」：必须把历史列表放回来，否则侧栏一片空白
    if (history) history.hidden = false;
    if (editor) editor.hidden = true;
  }
  const send = $('#admin-notice-send');
  const fresh = $('#admin-notice-new');
  if (open) {
    if (send) send.hidden = true;
    if (fresh) fresh.hidden = false;
  } else {
    if (send) send.hidden = true;      // 返回后回到历史视图，发送按钮属于编辑器
    if (fresh) fresh.hidden = false;
  }
}

async function openNoticeStatus(id) {
  showNoticeStatus(id);
  const list = $('#admin-notice-status-list');
  const titleNode = $('#admin-notice-status-title');
  if (!list) return;
  list.innerHTML = '';
  list.appendChild(el('div', 'admin-log-hint', '加载中…'));
  try {
    const data = await window.netana.get(`/api/admin/notice_status?id=${encodeURIComponent(id)}`);
    if (titleNode) titleNode.textContent = data.title || '';
    const blocks = data.blocks || [];
    const labelOf = (bid) => {
      const block = blocks.find((b) => b && b.id === bid) || {};
      return String(block.label || block.text || '').slice(0, 30) || '题目';
    };
    const rows = data.devices || [];
    list.innerHTML = '';
    if (!rows.length) {
      list.appendChild(el('div', 'admin-log-hint', '这条通知没有收件人'));
      return;
    }
    rows.forEach((row) => {
      const box = el('div', 'ns-row');
      const top = el('div', 'ns-top');
      top.appendChild(el('span', 'ns-name', row.name || String(row.code || '').slice(0, 8)));
      top.appendChild(el('span', `admin-tag ${row.read ? 'on' : 'off'}`, row.read ? '已读' : '未读'));
      if (data.interactive) {
        top.appendChild(el('span', `admin-tag ${row.answered ? 'on' : 'off'}`, row.answered ? '已回答' : '未回答'));
      }
      box.appendChild(top);
      const values = row.values || {};
      const parts = Object.keys(values).map((bid) => {
        const value = Array.isArray(values[bid]) ? values[bid].join('、') : String(values[bid]);
        return `${labelOf(bid)}：${value}`;
      });
      if (parts.length) {
        const answer = el('div', 'ns-answer');
        parts.forEach((part) => answer.appendChild(el('div', null, part)));
        box.appendChild(answer);
      }
      list.appendChild(box);
    });
  } catch (err) {
    list.innerHTML = '';
    list.appendChild(el('div', 'admin-log-hint', `加载失败：${err.message}`));
  }
}

// 抽屉里的提示条：发送成功/失败都写在这儿，别让它只闪一下状态点
let noticeTipTimer = null;
function noticeTip(level, text) {
  const node = $('#admin-notice-tip');
  if (!node) return;
  if (noticeTipTimer) { clearTimeout(noticeTipTimer); noticeTipTimer = null; }
  if (!text) { node.hidden = true; node.textContent = ''; return; }
  node.className = `admin-notice-tip ${level === 'ok' ? 'ok' : 'err'}`;
  node.textContent = text;
  node.hidden = false;
  if (level === 'ok') {
    noticeTipTimer = setTimeout(() => {
      noticeTipTimer = null;
      node.hidden = true;
    }, 4000);
  }
}

async function removeNotice(id, btn) {
  if (!id) return;
  if (btn) btn.disabled = true;
  try {
    await window.netana.post('/api/admin/notice_remove', { ids: [id] });
    const card = btn && btn.closest ? btn.closest('.admin-notice-item') : null;
    if (card) card.remove();
    const list = $('#admin-notice-list');
    if (list && !list.querySelector('.admin-notice-item')) {
      list.innerHTML = '';
      list.appendChild(el('div', 'admin-log-hint', '还没有发送过通知'));
    }
    flashStatus('live', '已删除');
  } catch (err) {
    if (btn) btn.disabled = false;
    flashStatus('error', `删除失败：${err.message}`);
  }
}

// 发出去之前先把模块整理干净（空文字块、少选项的选择块会被拦下来）
// 出错时把是哪个模块的问题一起带出来，界面直接把那张卡片标红
function blockError(index, message) {
  const err = new Error(message);
  err.blockIndex = index;
  return err;
}

function collectNoticeBlocks() {
  const out = [];
  noticeBlocks.forEach((block, index) => {
    if (block.type === 'text') {
      const text = String(block.text || '').trim();
      if (text) out.push({ type: 'text', text });
      return;
    }
    const label = String(block.label || '').trim();
    if (!label) throw blockError(index, `第 ${index + 1} 个模块没填题干`);
    if (block.type === 'input') {
      out.push({
        type: 'input',
        label,
        placeholder: String(block.placeholder || '').trim(),
        required: !!block.required,
      });
      return;
    }
    const options = (block.options || []).map((o) => String(o || '').trim()).filter(Boolean);
    if (options.length < 2) throw blockError(index, `第 ${index + 1} 个模块「${label}」至少要有两个选项`);
    out.push({
      type: 'choice',
      label,
      options,
      multiple: !!block.multiple,
      required: !!block.required,
    });
  });
  if (!out.length) throw new Error('内容不能为空');
  return out;
}

// 把出问题的模块卡片标红并滚到眼前
function markNoticeBlock(index) {
  const cards = [...document.querySelectorAll('#admin-notice-blocks .nb-card')];
  cards.forEach((card) => card.classList.remove('nb-card-err'));
  const card = cards[index];
  if (!card) return;
  card.classList.add('nb-card-err');
  try { card.scrollIntoView({ block: 'center' }); } catch (_e) { /* 老引擎没有 */ }
}

async function sendNotice() {
  const title = String(($('#admin-notice-title') || {}).value || '').trim();
  if (!title) { noticeTip('err', '标题不能为空'); flashStatus('error', '标题不能为空'); return; }
  let blocks;
  try {
    blocks = collectNoticeBlocks();
  } catch (err) {
    if (typeof err.blockIndex === 'number') markNoticeBlock(err.blockIndex);
    noticeTip('err', err.message);
    flashStatus('error', err.message);
    return;
  }
  const boxes = noticeTargetBoxes();
  const picked = boxes.filter((b) => b.checked).map((b) => b.value);
  if (!boxes.length) { noticeTip('err', '没有可发送的设备'); flashStatus('error', '没有可发送的设备'); return; }
  if (!picked.length) { noticeTip('err', '至少选一台设备'); flashStatus('error', '至少选一台设备'); return; }
  const all = $('#admin-notice-all');
  const targets = all && all.checked ? [] : picked;      // 全选就交给服务端展开
  const force = !!($('#admin-notice-force') || {}).checked; // 强制通知：对方开了勿扰也弹出
  const send = $('#admin-notice-send');
  if (send) send.disabled = true;
  noticeTip('', '');                                     // 先清掉上一次的提示
  try {
    const res = await window.netana.post('/api/admin/notice', { title, blocks, targets, force });
    const sent = (res && res.item && res.item.targets) || picked.length;
    flashStatus('live', `已发送给 ${sent} 台设备`);
    showNoticeEditor(false);
    // 发送成功也给一条明确回执（历史里虽然会多一条，但很容易被忽略）
    noticeTip('ok', `已发送给 ${sent} 台设备`);
    await loadNoticeHistory();
  } catch (err) {
    // 失败原因留在抽屉里：以前只闪一下状态点，看起来就像"点了没反应"
    const why = String((err && err.message) || '未知原因');
    noticeTip('err', `发送失败：${why}`);
    flashStatus('error', `发送失败：${why}`);
  } finally {
    if (send) send.disabled = false;
  }
}

// 单台设备的请求日志（近 100 条和服务器通信的记录）
let adminLogItem = null;
// 日志抽屉总共显示多少条（前台 + 后台合计，不是每栏各这么多）
// 日志抽屉每栏显示多少条（前台 100 + 后台 100，两栏各自独立）
const ADMIN_LOG_PER_PANE = 100;

function adminLogStatusTag(code) {
  const n = Number(code) || 0;
  const cls = n === 200 ? 'on' : (n === 429 ? 'warn' : (n >= 400 ? 'bad' : 'off'));
  return el('span', `admin-tag ${cls}`, String(code));
}

// 日志抽屉：上下两栏（前台 = 用户开着界面时的请求，后台 = 60 秒轮询）
function renderAdminLogRows(rows, boxId, emptyText) {
  const box = $(`#${boxId}`);
  if (!box) return 0;
  box.innerHTML = '';
  if (!rows.length) {
    const row = el('tr');
    const td = el('td', 'empty', emptyText);
    td.setAttribute('colspan', '5');
    row.appendChild(td);
    box.appendChild(row);
    return 0;
  }
  rows.forEach((item) => {
    const row = el('tr');
    adminCell(row, String(item.at || '—').replace(/^\d{4}-/, ''));   // 年份太长，去掉
    adminCell(row, item.method || 'GET');
    adminCell(row, String(item.path || '—'), 'code');
    const statusCell = el('td');
    statusCell.appendChild(adminLogStatusTag(item.status));
    row.appendChild(statusCell);
    adminCell(row, item.ms === -1 || item.ms === undefined ? '—' : `${item.ms} ms`);
    box.appendChild(row);
  });
  return rows.length;
}

// 日志抽屉只显示前台记录（人在界面上操作产生的请求）；后台轮询不展示
function renderAdminLogSplit(rows) {
  const list = Array.isArray(rows) ? rows : [];
  const foreground = list.filter((item) => item && item.ui === 'open').slice(0, ADMIN_LOG_PER_PANE);
  const fgCount = renderAdminLogRows(foreground, 'admin-log-fg-rows', '没有前台记录');
  if ($('#admin-log-fg-count')) $('#admin-log-fg-count').textContent = String(fgCount);
  return { fgCount };
}

function adminLogPlaceholder(text) {
  const box = $('#admin-log-fg-rows');
  if (!box) return;
  box.innerHTML = '';
  const row = el('tr');
  const td = el('td', 'empty', text);
  td.setAttribute('colspan', '5');
  row.appendChild(td);
  box.appendChild(row);
}

async function openAdminLogDrawer(item) {
  adminLogItem = item;
  // 大标题 = 设备名，右侧跟设备码（各栏表头再各自显示自己的条数）
  if ($('#admin-log-title')) $('#admin-log-title').textContent = item.name || '未命名设备';
  if ($('#admin-log-code')) $('#admin-log-code').textContent = item.code || '';
  adminLogPlaceholder('加载中…');
  openSideDrawer('admin-log');
  try {
    // limit = 每类各多少条：服务端回「前台 100 + 后台 100」，两栏各自独立，互不挤占
    const res = await window.netana.get(`/api/admin/requests?code=${encodeURIComponent(item.code)}&limit=${ADMIN_LOG_PER_PANE}`);
    if (!adminLogItem || adminLogItem.code !== item.code) return;      // 期间换了设备
    const rows = Array.isArray(res && res.requests) ? res.requests : [];
    renderAdminLogSplit(rows);
  } catch (err) {
    adminLogPlaceholder(`加载失败：${err.message}`);
  }
}

function renderAdminApplications(apps) {
  const box = $('#admin-application-rows');
  const count = $('#admin-apply-count');
  if (count) count.textContent = String(apps.length);
  const drawerCount = $('#admin-apply-count-drawer');
  if (drawerCount) drawerCount.textContent = String(apps.length);
  if (!box) return;
  box.innerHTML = '';
  if (!apps.length) {
    box.appendChild(el('div', 'admin-app-empty', '没有待审批的申请'));
    return;
  }
  apps.forEach((item) => {
    const card = el('div', 'admin-app');
    const line = (label, value, cls) => {
      const row = el('div', 'admin-app-line');
      row.appendChild(el('span', 'admin-app-label', label));
      row.appendChild(el('span', 'admin-app-value' + (cls ? ' ' + cls : ''), value || '—'));
      card.appendChild(row);
    };
    const kindLabel = APPLY_KIND_LABEL[item.kind] || APPLY_KIND_LABEL.access;
    line('类型', kindLabel);
    line('名称', item.name || '未命名');
    line('设备码', item.code, 'code');
    line('申请原因', item.reason || '—');
    line('时间', item.at || '—');

    const foot = el('div', 'admin-app-foot');
    // 通过：具体放行什么由服务端按类型决定（授权=30 天、恢复=只解停用、续期=再给 30 天）
    // 失败（如迁移目标设备不存在）由服务端给管理员发站内通知，界面不再弹错
    const pass = adminButton('通过', async () => {
      pass.disabled = true;
      reject.disabled = true;
      try {
        await window.netana.post('/api/admin/application', { action: 'approve', id: item.id });
        await loadAdminPage();
      } catch (_err) {
        pass.disabled = false;
        reject.disabled = false;
      }
    });
    const reject = adminButton('拒绝', async () => {
      pass.disabled = true;
      reject.disabled = true;
      try {
        await window.netana.post('/api/admin/application', { action: 'reject', id: item.id });
        await loadAdminPage();
      } catch (_err) {
        pass.disabled = false;
        reject.disabled = false;
      }
    });
    foot.appendChild(pass);
    foot.appendChild(reject);
    card.appendChild(foot);
    box.appendChild(card);
  });
}

let cachedDeviceCode = '';
async function currentDeviceCode() {
  if (cachedDeviceCode) return cachedDeviceCode;
  try {
    const info = await window.netana.settings.get();
    cachedDeviceCode = String((info && info.deviceCode) || '');
  } catch (_err) { cachedDeviceCode = ''; }
  return cachedDeviceCode;
}

async function loadAdminPage() {
  try {
    const data = await window.netana.get('/api/admin/overview');
    adminNoticeDevices = (data && data.devices) || [];
    adminSelfCode = await currentDeviceCode();
    renderAdminDevices((data && data.devices) || [], await currentDeviceCode());
    renderAdminApplications((data && data.applications) || []);
    const settings = (data && data.settings) || {};
    if ($('#admin-apply-enabled')) $('#admin-apply-enabled').checked = settings.applyEnabled !== false;
    if ($('#admin-all-suspended')) $('#admin-all-suspended').checked = !!settings.allSuspended;
    // 申请入口被系统自动关闭时给个明确标记（否则管理员只看到开关是关的，不知道谁关的）
    const note = $('#admin-apply-note');
    if (note) {
      const closed = settings.applyAutoClosed || null;
      const auto = !!closed && settings.applyEnabled === false;
      note.hidden = !auto;
      note.title = auto
        ? `${closed.at} 检测到异常申请量（${closed.window} 秒内 ${closed.count} 次），系统已自动关闭；确认无误后重新打开即可`
        : '';
    }
  } catch (err) {
    flashStatus('error', `授权管理加载失败：${err.message}`);
    const box = $('#admin-device-rows');
    if (box) {
      box.innerHTML = '';
      const row = el('tr');
      const td = el('td', 'empty', `加载失败：${err.message}`);
      td.setAttribute('colspan', '7');
      row.appendChild(td);
      box.appendChild(row);
    }
  }
}

async function adminToggleSetting(field, value) {
  try {
    await window.netana.post('/api/admin/settings', { [field]: value });
    flashStatus('live', '已保存');
    await loadAdminPage();
  } catch (err) {
    flashStatus('error', `保存失败：${err.message}`);
    await loadAdminPage();          // 失败时把开关状态刷新回服务端的真实值
  }
}

// 授权管理的两个右侧栏（添加设备 / 待审批申请）与时间线抽屉同一套动效
function openSideDrawer(key) {
  const mask = $(`#${key}-mask`);
  const box = $(`#${key}-drawer`);
  if (!mask || !box) return;
  mask.hidden = false;
  box.setAttribute('aria-hidden', 'false');
  mask.classList.remove('open');
  box.classList.remove('open');
  void box.offsetWidth;               // 先摘后挂，过渡一定从初始位移开始
  mask.classList.add('open');
  box.classList.add('open');
}

function closeSideDrawer(key) {
  const mask = $(`#${key}-mask`);
  const box = $(`#${key}-drawer`);
  if (!mask || !box) return;
  closeAllMenus();
  mask.classList.remove('open');
  box.classList.remove('open');
  box.setAttribute('aria-hidden', 'true');
  window.setTimeout(() => { mask.hidden = true; }, 300);
}

function adminOpenAddDrawer() {
  // 每次打开都是空表单：上次填了一半的设备码留着最容易误加
  if ($('#admin-add-name')) $('#admin-add-name').value = '';
  if ($('#admin-add-code')) $('#admin-add-code').value = '';
  if ($('#admin-add-days')) $('#admin-add-days').value = '';
  if ($('#admin-add-role')) { $('#admin-add-role').value = 'member'; refreshDropdown('admin-add-role'); }
  syncAdminDaysLock('member', $('#admin-add-days'), '留空不添加，0 = 永久');
  if ($('#admin-add-submit')) $('#admin-add-submit').disabled = false;
  openSideDrawer('admin-add');
  if ($('#admin-add-name')) $('#admin-add-name').focus();
}

async function adminOpenApplyDrawer() {
  openSideDrawer('admin-apply');       // 先开再拉数据：抽屉里立刻就有内容（哪怕是上一轮的）
  await loadAdminPage();               // 打开时静默刷新一次，避免看到过期的待审批列表
}

async function adminAddDevice() {
  const name = String(($('#admin-add-name') && $('#admin-add-name').value) || '').trim();
  const code = String(($('#admin-add-code') && $('#admin-add-code').value) || '').trim().toLowerCase();
  const role = ($('#admin-add-role') && $('#admin-add-role').value) || 'member';
  // 管理员固定永久：天数不提交（服务端也不接受）
  const days = role === 'admin' ? 0 : Number(($('#admin-add-days') && $('#admin-add-days').value) || 0);
  if (!code) { flashStatus('error', '请填写设备码'); return; }
  if ($('#admin-add-submit')) $('#admin-add-submit').disabled = true;
  try {
    await window.netana.post('/api/admin/device', { action: 'add', code, name, role, days });
    if ($('#admin-add-name')) $('#admin-add-name').value = '';
    if ($('#admin-add-code')) $('#admin-add-code').value = '';
    if ($('#admin-add-days')) $('#admin-add-days').value = '';
    flashStatus('live', '已添加');
    closeSideDrawer('admin-add');
    await loadAdminPage();
  } catch (err) {
    flashStatus('error', `添加失败：${err.message}`);
  } finally {
    if ($('#admin-add-submit')) $('#admin-add-submit').disabled = false;
  }
}

function openNotice(requireAccept) {
  const modal = $('#notice-modal');
  const mask = $('#notice-mask');
  if (!modal || !mask) return;
  renderNoticeBody(noticeText);
  const ok = $('#notice-ok');
  const close = $('#notice-close');
  ok.style.display = requireAccept ? '' : 'none';
  close.style.display = requireAccept ? 'none' : '';
  mask.hidden = false;
  modal.hidden = false;
  void modal.offsetWidth;            // 先摘后挂：让过渡从初始位置开始
  mask.classList.add('open');
  modal.classList.add('open');
}

function closeNotice() {
  const modal = $('#notice-modal');
  const mask = $('#notice-mask');
  if (!modal || !mask) return;
  mask.classList.remove('open');
  modal.classList.remove('open');
  window.setTimeout(() => { mask.hidden = true; modal.hidden = true; }, 200);
}

// ---- 我要留言：发到管理员邮箱（服务端限流：每台设备 24h 最多 5 条）----
function openMessage() {
  const modal = $('#msg-modal');
  const mask = $('#msg-mask');
  const text = $('#msg-text');
  const hint = $('#msg-hint');
  if (!modal || !mask) return;
  if (text) text.value = '';
  if (hint) { hint.textContent = ''; hint.className = 'msg-hint'; }
  const send = $('#msg-send');
  if (send) send.disabled = false;
  mask.hidden = false;
  modal.hidden = false;
  void modal.offsetWidth;            // 先摘后挂：让过渡从初始位置开始
  mask.classList.add('open');
  modal.classList.add('open');
  if (text) { try { text.focus(); } catch (_err) { /* ignore */ } }
}

function closeMessage() {
  const modal = $('#msg-modal');
  const mask = $('#msg-mask');
  if (!modal || !mask) return;
  mask.classList.remove('open');
  modal.classList.remove('open');
  window.setTimeout(() => { mask.hidden = true; modal.hidden = true; }, 200);
}

async function sendMessage() {
  const text = String(($('#msg-text') || {}).value || '').trim();
  const hint = $('#msg-hint');
  if (!text) {
    if (hint) { hint.textContent = '留言内容不能为空'; hint.className = 'msg-hint err'; }
    return;
  }
  const send = $('#msg-send');
  if (send) send.disabled = true;
  if (hint) { hint.textContent = ''; hint.className = 'msg-hint'; }
  try {
    const res = await window.netana.post('/api/message', { text });
    const remain = res && typeof res.remaining === 'number' ? res.remaining : null;
    closeMessage();
    flashStatus('live', remain === null ? '留言已发送' : `留言已发送（今日还可留言 ${remain} 条）`);
  } catch (err) {
    if (hint) { hint.textContent = String((err && err.message) || '发送失败'); hint.className = 'msg-hint err'; }
  } finally {
    if (send) send.disabled = false;
  }
}

// ---- 全服广播：和「我要留言」同一套弹窗（文本 + 提交/取消）----
function openBroadcast() {
  const modal = $('#broadcast-modal');
  const mask = $('#broadcast-mask');
  const text = $('#broadcast-text');
  const hint = $('#broadcast-hint');
  if (!modal || !mask) return;
  if (text) text.value = '';
  if (hint) { hint.textContent = ''; hint.className = 'msg-hint'; }
  const send = $('#broadcast-send');
  if (send) send.disabled = false;
  mask.hidden = false;
  modal.hidden = false;
  void modal.offsetWidth;            // 先摘后挂：让过渡从初始位置开始
  mask.classList.add('open');
  modal.classList.add('open');
  if (text) { try { text.focus(); } catch (_err) { /* ignore */ } }
}

function closeBroadcast() {
  const modal = $('#broadcast-modal');
  const mask = $('#broadcast-mask');
  if (!modal || !mask) return;
  mask.classList.remove('open');
  modal.classList.remove('open');
  window.setTimeout(() => { mask.hidden = true; modal.hidden = true; }, 200);
}

async function sendBroadcast() {
  const text = String(($('#broadcast-text') || {}).value || '').trim();
  const hint = $('#broadcast-hint');
  if (!text) {
    if (hint) { hint.textContent = '广播内容不能为空'; hint.className = 'msg-hint err'; }
    return;
  }
  const send = $('#broadcast-send');
  if (send) send.disabled = true;
  if (hint) { hint.textContent = ''; hint.className = 'msg-hint'; }
  try {
    const res = await window.netana.post('/api/activity/broadcast', { text });
    const count = (res && res.targets) || 0;
    closeBroadcast();
    flashStatus('live', `广播已发出（${count} 台设备）`);
  } catch (err) {
    if (hint) { hint.textContent = String((err && err.message) || '发送失败'); hint.className = 'msg-hint err'; }
  } finally {
    if (send) send.disabled = false;
  }
}

// ---- 称号说明：终端档案卡里的入口 ----
function openTitles() {
  const modal = $('#titles-modal');
  const mask = $('#titles-mask');
  if (!modal || !mask) return;
  mask.hidden = false;
  modal.hidden = false;
  void modal.offsetWidth;            // 先摘后挂：让过渡从初始位置开始
  mask.classList.add('open');
  modal.classList.add('open');
}

function closeTitles() {
  const modal = $('#titles-modal');
  const mask = $('#titles-mask');
  if (!modal || !mask) return;
  mask.classList.remove('open');
  modal.classList.remove('open');
  window.setTimeout(() => { mask.hidden = true; modal.hidden = true; }, 200);
}

// ---------------------------------------------------------------------------
// 版本提示：拿服务端 /api/health 里的「最低版本要求」和本机版本比
//   · 本机 < minVersion：服务端会 426 拒绝，这里提前锁定并弹一次提醒
//   · 本机 ≥ minVersion：不打扰（服务端只要求最低版本，不跟踪"最新"）
// ---------------------------------------------------------------------------
let outdatedShown = false;
let serverMinVersion = '';

function normalizeVersion(text) {
  return String(text || '').trim().replace(/^[vV]/, '');
}

// 版本比较：0.2.10 > 0.2.9（按数字逐段比，缺失的段按 0 补）
function compareVersion(left, right) {
  const parse = (text) => normalizeVersion(text).split('.').map((part) => {
    const digits = String(part).match(/^\d+/);
    return digits ? Number(digits[0]) : 0;
  });
  const a = parse(left);
  const b = parse(right);
  const size = Math.max(a.length, b.length);
  for (let i = 0; i < size; i += 1) {
    const x = a[i] || 0;
    const y = b[i] || 0;
    if (x !== y) return x > y ? 1 : -1;
  }
  return 0;
}

function showOutdatedNotice() {
  // 免责声明已经弹出来的话直接收掉：这时候只剩"去更新"一件事
  if ($('#notice-modal') && $('#notice-modal').classList.contains('open')) closeNotice();
  if (outdatedShown) return;               // 每次启动只弹一次，别让轮询反复弹
  const modal = $('#outdated-modal');
  const mask = $('#outdated-mask');
  if (!modal || !mask) return;
  outdatedShown = true;
  // 版本号已经显示在「设置选项 → 版本号」里，弹窗不再重复写"本机 x，需要 y"
  mask.hidden = false;
  modal.hidden = false;
  void modal.offsetWidth;                 // 先摘后挂：让过渡从初始位置开始
  mask.classList.add('open');
  modal.classList.add('open');
}

function closeOutdatedNotice() {
  const modal = $('#outdated-modal');
  const mask = $('#outdated-mask');
  if (!modal || !mask) return;
  mask.classList.remove('open');
  modal.classList.remove('open');
  window.setTimeout(() => { mask.hidden = true; modal.hidden = true; }, 200);
}

// 读服务端的最低版本要求并与本机比对（/api/health 不受版本闸门限制，任何时候都能问）
async function checkServerVersion() {
  if (!window.netana || !window.netana.get) return;
  let health = null;
  try {
    health = await window.netana.get('/api/health');
  } catch (_err) {
    return;                                // 连不上就保持现状，不误报
  }
  serverMinVersion = normalizeVersion(health && health.minVersion);
  let local = '';
  try {
    const info = await window.netana.settings.get();
    local = normalizeVersion(info && info.version);
  } catch (_err) { /* 拿不到本机版本就不比 */ }
  if (!local || !serverMinVersion) return;   // 服务端没设最低版本：不校验

  const belowMin = compareVersion(local, serverMinVersion) < 0;
  if (belowMin) {
    if (!versionOutdated) {
      versionOutdated = true;                // 服务端会 426，这里提前锁定 + 弹一次提醒
      accessMemo = '';
      applyAccess();
    }
    showOutdatedNotice();
  } else if (versionOutdated) {
    versionOutdated = false;                 // 服务端放宽了要求：解锁
    accessMemo = '';
    applyAccess();
  }
}

// ---------------------------------------------------------------------------
// 服务器繁忙（终端通道占满，429）：和版本过旧同一套——弹窗 + 只留设置页
// ---------------------------------------------------------------------------
let busyShown = false;

function showBusyNotice(detail) {
  if (!serverBusy) {
    serverBusy = true;
    accessMemo = '';                      // 状态变了，强制重算一次界面
    applyAccess();
  }
  if (busyShown) return;                  // 这一轮占线只弹一次
  const modal = $('#busy-modal');
  const mask = $('#busy-mask');
  if (!modal || !mask) return;
  busyShown = true;
  const detailNode = $('#busy-detail');
  if (detailNode) detailNode.textContent = String(detail || '').trim();
  mask.hidden = false;
  modal.hidden = false;
  void modal.offsetWidth;                 // 先摘后挂：让过渡从初始位置开始
  mask.classList.add('open');
  modal.classList.add('open');
}

function closeBusyNotice() {
  const modal = $('#busy-modal');
  const mask = $('#busy-mask');
  if (!modal || !mask) return;
  mask.classList.remove('open');
  modal.classList.remove('open');
  window.setTimeout(() => { mask.hidden = true; modal.hidden = true; }, 200);
}

// 恢复（名额空出来了）：解锁界面，下次再占满还能重新弹
function clearBusyState() {
  if (!serverBusy) return;
  serverBusy = false;
  busyShown = false;
  accessMemo = '';
  applyAccess();
  closeBusyNotice();
}

// 首次启动检查：主进程会把 notice.txt 的内容和指纹一起送过来
async function maybeShowNotice() {
  if (!window.netana || !window.netana.notice) return;
  try {
    const info = await window.netana.notice.get();
    if (!info || !info.text) return;              // 没有 notice.txt 就不打扰
    noticeText = info.text;
    // 版本过旧时不弹免责声明：这时候用户只能去更新，两个弹窗叠在一起只会互相挡
    if (versionOutdated) return;
    if (!info.accepted) openNotice(true);         // 没确认过 / 内容变了
  } catch (_err) { /* 读不到就静默跳过，不影响使用 */ }
}

async function acceptNotice() {
  try {
    if (window.netana && window.netana.notice) await window.netana.notice.accept();
  } catch (_err) { /* 记录失败也不阻塞 */ }
  closeNotice();
}

// 立即刷新：看板走主进程 SWR 刷新，其它页面重拉对应数据
function refreshCurrentPage() {
  if (!window.netana) return;
  // 手动刷新次数记一笔（成就「狂怒的刷新键」，随下一次心跳上报）
  if (window.netana.activityBurst) window.netana.activityBurst();
  window.netana.refresh();
  if (currentPage === 'events') loadEvents();
  else if (currentPage === 'monitor') loadMonitor();
  else if (currentPage === 'custom') loadCustomEvents();
  else if (currentPage === 'rank') loadLeaderboardPage();
  else if (currentPage === 'dashboard') {
    const isDefault = !source && topN === 10 && scope === '最近 24 小时';
    if (!isDefault) loadDashboard();
  }
}

// ---------------------------------------------------------------------------
// 数据入口
// ---------------------------------------------------------------------------
// 首屏时序：主进程先推本地缓存（约 0.3s），紧接着推实时数据（约 1s）。
// 两次内容通常不一样（缓存里的采集时间更早、榜单/词频也旧）。
// 如果先画缓存、再画实时，用户就会看到看板出现后不到 1 秒整块内容换一遍——
// 也就是「刚进软件的时候闪一下」。所以首屏的缓存先压住等实时数据，只画一次；
// 等不到（离线 / 服务慢）才退回缓存，保证窗口不会一直不出来。
const FIRST_CACHE_HOLD_MS = 1500;
let heldCache = null;
let holdTimer = null;

function applyDashboard(payload) {
  if (!payload || typeof payload !== 'object' || !payload.dashboard) return;

  // final 表示主进程这一轮已经结束（拉取失败退回缓存等），后面不会马上再来数据：
  // 这种情况下缓存就是最终内容，不用再压着等
  if (!firstScreenDrawn && payload.origin === 'cache' && !payload.final) {
    heldCache = payload.dashboard;
    if (!holdTimer) {
      holdTimer = window.setTimeout(() => {
        holdTimer = null;
        const cached = heldCache;
        heldCache = null;
        if (!firstScreenDrawn && cached) {
          showDashboard({ origin: 'cache', dashboard: cached });
        }
      }, FIRST_CACHE_HOLD_MS);
    }
    return;                                  // 压住：等实时数据来了一起画
  }
  if (holdTimer) { window.clearTimeout(holdTimer); holdTimer = null; }
  heldCache = null;
  showDashboard(payload);
}

function showDashboard(payload) {
  dashboard = payload.dashboard;
  ingestHotlists(payload.dashboard);      // 老服务端可能没有 hotlists，取不到就算了
  if (currentPage === 'dashboard') {
    // 用户改过数据源/Top N/词频范围时，推送的默认数据不能覆盖其选择 → 按当前控件重拉
    const isDefault = !source && topN === 10 && scope === '最近 24 小时';
    if (isDefault) renderDashboard();
    else loadDashboard();
  }
  // 首屏画完之后再去后台取全源榜单（不挡首屏、失败也不影响使用）
  window.setTimeout(() => ensureHotlists(), 800);
  if (payload.origin === 'cache' || payload.origin === 'empty') {
    flashStatus('connecting', '本地缓存 · 等待网络更新…');
  }
}

document.addEventListener('DOMContentLoaded', () => {
  if (!window.netana) {
    // 这一条要一直显示（瞬时提示会被覆盖成"实时"）
    applyStatus('error', 'IPC 桥未就绪（preload 未加载）');
    return;
  }
  // 极端情况下数据一直没回来，也不要把加载页永久盖在界面上
  window.setTimeout(hideBootSplash, 15000);
  watchBootSplashStability();
  watchBootMainHealth();
  window.netana.onData(applyDashboard);
  if (window.netana.onModeChanged) {
    window.netana.onModeChanged((payload) => {
      renderDataMode = payload && payload.mode === 'server' ? 'server' : 'local';
      // 两套数据池切换后，清掉渲染进程里按旧模式拉取的缓存，再按当前页重拉。
      // 当前选中的单源属于旧数据池，不能带入新数据池，否则会查出一个不存在的来源，看板空白。
      source = '';
      aggregateBoard = [];
      boardLoadingKey = null;
      const sourceSelect = $('#source-select');
      if (sourceSelect) {
        sourceSelect.value = '';
        refreshDropdown('source-select');
      }
      drawnDashboard = { head: '', board: '', trend: '', words: '', sources: '' };
      dashboard = null;
      dashboardCache.clear();
      hotlistsBySource.clear();
      hotlistsFetchedAt = 0;
      events = [];
      eventsTotal = 0;
      eventsRevealAll = false;
      currentEventKey = '';
      currentEvent = null;
      similarCandidates = [];
      manualEvents = [];
      manualSelected = [];
      mergedNodes = [];
      mergeAction = null;
      pendingFocus = '';
      pendingFocusTitle = '';
      if (currentPage === 'dashboard') loadDashboard();
      else if (currentPage === 'events') loadEvents();
      else if (currentPage === 'custom') loadCustomEvents();
    });
  }
  // 启动时同步数据模式，确保首张图在本地模式用补间动画、服务器模式用原版 notMerge。
  if (window.netana.local && window.netana.local.mode
      && typeof window.netana.local.mode.get === 'function') {
    window.netana.local.mode.get().then((payload) => {
      const nextMode = payload && payload.mode === 'server' ? 'server' : 'local';
      if (nextMode === renderDataMode) return;
      renderDataMode = nextMode;
      if (currentPage === 'dashboard') loadDashboard();
      else if (currentPage === 'events') loadEvents();
      else if (currentPage === 'custom') loadCustomEvents();
    }).catch(() => {});
  }
  window.netana.onStatus((status) => {
    const level = status && status.level ? status.level : '';
    const detail = (status && status.detail) || '';
    applyStatus(level, detail);          // 主进程的状态是"真实状态"，页面提示结束后要回到它
  });

  // 版本过旧：服务端 426 时（并且主动比对 /api/health）弹一次提醒
  if (window.netana.onOutdated) {
    window.netana.onOutdated(() => { checkServerVersion(); });
  }
  checkServerVersion();
  // 服务器繁忙（终端通道占满）：弹窗 + 锁定，恢复后自动解锁
  if (window.netana.onBusy) {
    window.netana.onBusy((payload) => {
      if (payload && payload.busy === false) clearBusyState();
      else showBusyNotice(payload && payload.detail);
    });
  }
  if ($('#busy-close')) $('#busy-close').addEventListener('click', closeBusyNotice);
  if ($('#busy-mask')) $('#busy-mask').addEventListener('click', closeBusyNotice);
  if ($('#outdated-close')) $('#outdated-close').addEventListener('click', closeOutdatedNotice);
  if ($('#outdated-mask')) $('#outdated-mask').addEventListener('click', closeOutdatedNotice);

  // 自绘提示气泡（替换原生 title 的方角灰底提示）
  initTooltips();

  // 右上角三键改用窗口原生控件（titleBarOverlay）；不再绑定自绘按钮，
  // 也不加载自绘标题栏的雪花/圆点。initTitlebarGlyphs 在找不到 .traffic-lights 时会自动跳过。
  initTitlebarGlyphs();
  // 页面里右键不弹菜单（顶栏交给系统拖动了，会弹 Windows 的窗口菜单，那是已知代价；
  // 输入框里保留原生行为，否则剪切/复制/粘贴入口就没了）
  document.addEventListener('contextmenu', (event) => {
    const target = event.target;
    if (!(target instanceof Element)) return;
    if (target.closest('input, textarea, [contenteditable="true"]')) return;
    event.preventDefault();
  });
  initRegenAvailability();
  // 红黄绿灯的失焦态：窗口不活跃时三个按钮统一变灰（macOS 行为）
  if (window.netana.onWinFocus) {
    window.netana.onWinFocus((payload) => {
      const focused = !(payload && payload.focused === false);
      document.body.classList.toggle('window-inactive', !focused);
      if (!focused) setGlyphsVisible(false);      // 失焦时把符号一起收掉
    });
  }

  // 自绘左侧栏下拉框（隐藏原生 select，改用圆角深色菜单）
  ['source-select', 'scope-select', 'events-hours', 'events-limit', 'events-dynamic', 'src-mode-select', 'loc-server-conn', 'conn-mode', 'watermark-mode', 'dnd-mode', 'admin-add-role', 'admin-dev-role', 'append-select'].forEach(initDropdown);
  // 自绘日期 / 时间选择器（自定义事件时间线编辑用）
  initDatePicker();
  initTimePicker();
  // 菜单是 fixed 定位：滚动时跟随锚点重新定位（锚点滚出视口才收起），
  // 菜单内部滚动（长列表翻页）不触发；窗口缩放时同样重新定位
  let menuRepositionRaf = 0;
  window.addEventListener('scroll', (event) => {
    const target = event.target;
    if (target && target.closest && target.closest('.dd-menu')) return;
    if (menuRepositionRaf) return;
    menuRepositionRaf = window.requestAnimationFrame(() => {
      menuRepositionRaf = 0;
      repositionMenus();
    });
  }, { capture: true, passive: true });
  window.addEventListener('resize', repositionMenus);

  // 侧栏导航
  document.querySelectorAll('.nav-btn').forEach((button) => {
    button.addEventListener('click', () => {
      const page = button.dataset.page;
      // 原版入口语义：从侧栏进入事件追踪时默认只看有新进展的事件；
      // 从看板的「追踪」按钮进入时由 focusEventForTopic() 改为展示全部事件。
      if (page === 'events') {
        const dynamicBox = $('#events-dynamic');
        if (dynamicBox) {
          dynamicBox.value = '1';
          refreshDropdown('events-dynamic');
        }
        events = [];
        eventsRevealAll = false;
      }
      switchPage(page);
    });
  });

  // 立即刷新：吸顶 header 右上角，触发当前页面的数据重拉
  $('#refresh').addEventListener('click', refreshCurrentPage);

  // 数据源 / 词频范围 / Top N
  $('#source-select').addEventListener('change', async (event) => {
    source = event.target.value;
    // 榜单：本地字典当场换（服务端随 /api/hotlists 一次性给的），不用等请求
    renderDashboard();
    const finishScroll = beginDashboardScroll();
    // 兜底：本地没有这份榜单时（服务端还没 /api/hotlists、上一次没取到，
    // 或者切回「全部」时缓存的合并榜为空），退回拉整卡，别把用户晾在"暂无数据"上
    const hasLocal = source
      ? (hotlistsBySource.get(source) || []).length > 0
      : aggregateBoard.length > 0;
    if (!hasLocal) {
      if (source) ensureHotlists(true);   // 单源缺数据时顺手补一次全源榜单
      boardLoadingKey = source || 'all';  // 榜单区显示"加载中…"
      loadDashboard().finally(() => {
        boardLoadingKey = null;
        finishScroll();
      });
      return;
    }
    boardLoadingKey = null;
    // 图表/词频/词云：两个轻量接口并行，谁先回来先画谁
    refreshSourceCharts().finally(finishScroll);
  });
  $('#scope-select').addEventListener('change', async (event) => {
    scope = event.target.value;
    await reloadDashboardTop();
  });
  $('#topn').addEventListener('input', (event) => {
    topN = Number(event.target.value);
    $('#topn-value').textContent = String(topN);
    syncRangeFill(event.target);
  });
  $('#topn').addEventListener('change', () => loadDashboard());
  initRanges();
  initAutoHideScrollbars();

  // 事件页控件
  if ($('#events-rows')) {
    $('#events-rows').addEventListener('scroll', scheduleEventVirtualRender, { passive: true });
    window.addEventListener('resize', scheduleEventVirtualRender);
  }
  $('#events-hours').addEventListener('change', () => {
    eventsRevealAll = false;
    loadEvents();
  });
  $('#events-limit').addEventListener('change', () => {
    eventsRevealAll = false;
    // 「全部」要重新问服务端要全量（默认只回 400 条）；切成 20/50/100 用本地已有数据即可
    if (eventsLimit() === 0) loadEvents();
    else renderEventsList();
  });
  $('#events-search').addEventListener('input', (event) => {
    eventsQuery = event.target.value.trim();
    renderEventsList();
  });
  $('#events-dynamic').addEventListener('change', () => {
    eventsRevealAll = false;
    loadEvents();
  });
  $('#analyze-btn').addEventListener('click', analyzeCurrentEvent);
  $('#similar-btn').addEventListener('click', openSimilar);
  $('#merge-btn').addEventListener('click', () => startMergeEdit({ type: 'create' }));
  $('#append-btn').addEventListener('click', () => startMergeEdit({
    type: 'append',
    targetId: $('#append-select').value,
    title: $('#append-select').selectedOptions[0]?.textContent || '',
  }));
  $('#merge-confirm-btn').addEventListener('click', confirmMerge);
  $('#merge-back-btn').addEventListener('click', showMergePick);

  // 自定义事件页控件
  $('#custom-search').addEventListener('input', (event) => {
    customQuery = event.target.value.trim();
    renderCustomList();
  });
  $('#custom-edit-btn').addEventListener('click', openTimelineDrawer);
  $('#timeline-drawer-cancel').addEventListener('click', drawerClose);
  $('#timeline-drawer-save').addEventListener('click', drawerSave);
  $('#timeline-drawer-mask').addEventListener('click', drawerClose);
  $('#similar-drawer-mask').addEventListener('click', closeSimilarModal);
  // 免责声明：首次启动的确认框只能点「我已知晓」；回看模式可以点遮罩/Esc 关闭
  $('#notice-ok').addEventListener('click', acceptNotice);
  $('#notice-close').addEventListener('click', closeNotice);
  $('#notice-mask').addEventListener('click', () => {
    if ($('#notice-close').style.display !== 'none') closeNotice();
  });
  $('#notice-link').addEventListener('click', () => openNotice(false));
  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape') return;
    if ($('#notice-modal').classList.contains('open')) {
      if ($('#notice-close').style.display !== 'none') closeNotice();
      return;
    }
    if ($('#timeline-drawer').classList.contains('open')) drawerClose();
    else if ($('#similar-modal').classList.contains('open')) closeSimilarModal();
    else if ($('#admin-add-drawer').classList.contains('open')) closeSideDrawer('admin-add');
    else if ($('#admin-apply-drawer').classList.contains('open')) closeSideDrawer('admin-apply');
    else if ($('#admin-dev-drawer').classList.contains('open')) closeSideDrawer('admin-dev');
    else if ($('#admin-log-drawer').classList.contains('open')) closeSideDrawer('admin-log');
  });
  maybeShowNotice();          // 首次启动 / notice.txt 有更新时弹一次
  initWatermark();            // 溯源水印：本机设备码 + 当天日期，斜排铺满窗口
  // 主界面在首次授权状态回来前保持隐藏：拉回来就显示（loadAccess 内部恢复）；
  // 兜底 3 秒后无论如何先显示，避免 /api/me 卡住时界面一直空着
  accessPendingTimer = window.setTimeout(clearAccessPending, 3000);
  loadAccess();               // 拉服务端授权状态：未授权只显示设置页、管理员多一个授权管理
  startAccessWatch();         // 之后每 20 秒复查一次：停用/放行都当场生效，不用重启
  // 主进程收到 403（被停用 / 移出名单）时会喊一声，立刻复查，不必等下一次轮询
  if (window.netana.onAccessCheck) {
    window.netana.onAccessCheck(() => { loadAccess(); });
  }

  // ---- 授权申请（未授权设备用） ----
  $('#apply-submit').addEventListener('click', submitApply);
  if ($('#applymsg-ok')) $('#applymsg-ok').addEventListener('click', closeApplyResultModal);
  if ($('#applymsg-mask')) $('#applymsg-mask').addEventListener('click', closeApplyResultModal);
  // 续期申请（普通成员，剩余 ≤ 7 天时才有这个入口）
  // 续期申请：按钮只负责弹窗，弹窗里填理由后点「确定」提交
  if ($('#renew-apply')) $('#renew-apply').addEventListener('click', openRenewModal);
  if ($('#renew-cancel')) $('#renew-cancel').addEventListener('click', closeRenewModal);
  if ($('#renew-mask')) $('#renew-mask').addEventListener('click', closeRenewModal);
  if ($('#renew-submit')) $('#renew-submit').addEventListener('click', submitRenewApply);
  if ($('#renew-reason')) {
    $('#renew-reason').addEventListener('keydown', (event) => {
      if (event.key === 'Enter') submitRenewApply();
    });
  }
  $('#apply-name').addEventListener('keydown', (event) => { if (event.key === 'Enter') submitApply(); });
  $('#apply-reason').addEventListener('keydown', (event) => { if (event.key === 'Enter') submitApply(); });

  // ---- 授权管理（管理员 + SSH 模式） ----
  $('#admin-refresh').addEventListener('click', loadAdminPage);
  $('#admin-add-submit').addEventListener('click', adminAddDevice);
  $('#admin-apply-enabled').addEventListener('change', (event) => adminToggleSetting('applyEnabled', event.target.checked));
  $('#admin-all-suspended').addEventListener('change', (event) => adminToggleSetting('allSuspended', event.target.checked));
  // 添加设备 / 待审批申请：都做成右侧栏
  $('#admin-add-open').addEventListener('click', adminOpenAddDrawer);
  $('#admin-add-cancel').addEventListener('click', () => closeSideDrawer('admin-add'));
  $('#admin-add-mask').addEventListener('click', () => closeSideDrawer('admin-add'));
  $('#admin-add-code').addEventListener('keydown', (event) => { if (event.key === 'Enter') adminAddDevice(); });
  $('#admin-apply-open').addEventListener('click', adminOpenApplyDrawer);
  $('#admin-apply-close').addEventListener('click', () => closeSideDrawer('admin-apply'));
  $('#admin-apply-mask').addEventListener('click', () => closeSideDrawer('admin-apply'));
  // 单台设备抽屉（表格里每行只有「管理」一个按钮）
  $('#admin-dev-save').addEventListener('click', adminSaveDevice);
  $('#admin-dev-cancel').addEventListener('click', () => closeSideDrawer('admin-dev'));
  $('#admin-dev-mask').addEventListener('click', () => closeSideDrawer('admin-dev'));
  $('#admin-dev-toggle').addEventListener('click', adminToggleDevice);
  $('#admin-dev-remove').addEventListener('click', adminRemoveDevice);
  $('#admin-dev-role').addEventListener('change', (event) => syncAdminDaysLock(event.target.value, $('#admin-dev-days')));
  $('#admin-add-role').addEventListener('change', (event) => syncAdminDaysLock(event.target.value, $('#admin-add-days'), '留空不添加，0 = 永久'));
  // 通知推送抽屉
  $('#admin-notice-open').addEventListener('click', openNoticeDrawer);
  $('#admin-notice-close').addEventListener('click', () => closeSideDrawer('admin-notice'));
  $('#admin-notice-mask').addEventListener('click', () => closeSideDrawer('admin-notice'));
  $('#admin-notice-new').addEventListener('click', () => showNoticeEditor(true));
  $('#admin-notice-send').addEventListener('click', () => {
    // 任何没被内部 catch 住的异常也要让用户看见，别静默失败
    sendNotice().catch((err) => {
      noticeTip('err', `发送失败：${(err && err.message) || '未知原因'}`);
    });
  });
  // 内容模块：文字 / 输入 / 选择
  document.querySelectorAll('[data-notice-add]').forEach((btn) => {
    btn.addEventListener('click', () => {
      noticeBlocks.push(noticeBlockDefault(btn.dataset.noticeAdd));
      renderNoticeBlocks();
    });
  });
  const noticeStatusBack = $('#admin-notice-status-back');
  if (noticeStatusBack) {
    noticeStatusBack.addEventListener('click', async () => {
      showNoticeStatus('');
      await loadNoticeHistory();
    });
  }
  $('#admin-notice-all').addEventListener('change', (event) => {
    noticeTargetBoxes().forEach((b) => { b.checked = !!event.target.checked; });
  });
  // 请求日志抽屉
  $('#admin-log-close').addEventListener('click', () => closeSideDrawer('admin-log'));
  $('#admin-log-mask').addEventListener('click', () => closeSideDrawer('admin-log'));
  $('#admin-dev-name').addEventListener('keydown', (event) => { if (event.key === 'Enter') adminSaveDevice(); });
  $('#admin-dev-days').addEventListener('keydown', (event) => { if (event.key === 'Enter') adminSaveDevice(); });

  // ---- 时长榜 / 使用统计 ----
  document.querySelectorAll('#rank-window .seg-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      rankWindow = btn.dataset.win === 'week' ? 'week' : 'today';
      document.querySelectorAll('#rank-window .seg-btn').forEach((b) => b.classList.toggle('active', b === btn));
      loadLeaderboardPage();
    });
  });

  // ---- 终端档案：称号后缀 / 置顶 / 全服广播（设置页「称号特权」链接行）----
  if ($('#profile-suffix-row')) $('#profile-suffix-row').addEventListener('click', openSuffixModal);
  if ($('#suffix-cancel')) $('#suffix-cancel').addEventListener('click', closeSuffixModal);
  if ($('#suffix-mask')) $('#suffix-mask').addEventListener('click', closeSuffixModal);
  if ($('#suffix-submit')) $('#suffix-submit').addEventListener('click', submitSuffix);
  if ($('#suffix-input')) {
    $('#suffix-input').addEventListener('keydown', (event) => {
      if (event.key === 'Enter') submitSuffix();
    });
  }
  if ($('#profile-top')) {
    $('#profile-top').addEventListener('click', async () => {
      try {
        await window.netana.post('/api/activity/top', {});
        flashStatus('live', '已置顶时长榜（24 小时）');
        if (currentPage === 'rank') loadLeaderboardPage();
      } catch (err) {
        flashStatus('error', `置顶失败：${err.message}`);
      }
    });
  }
  if ($('#profile-broadcast')) {
    $('#profile-broadcast').addEventListener('click', openBroadcast);
  }
  if ($('#profile-titles')) $('#profile-titles').addEventListener('click', openTitles);
  if ($('#titles-close')) $('#titles-close').addEventListener('click', closeTitles);
  if ($('#titles-mask')) $('#titles-mask').addEventListener('click', closeTitles);
  if ($('#broadcast-cancel')) $('#broadcast-cancel').addEventListener('click', closeBroadcast);
  if ($('#broadcast-mask')) $('#broadcast-mask').addEventListener('click', closeBroadcast);
  if ($('#broadcast-send')) $('#broadcast-send').addEventListener('click', sendBroadcast);
  if ($('#broadcast-text')) {
    $('#broadcast-text').addEventListener('keydown', (event) => {
      if (event.key === 'Enter') sendBroadcast();
    });
  }
  // ---- 更新完成：应用内模态（和免责声明同一样式） ----
  if (window.netana.onUpdateDone) {
    window.netana.onUpdateDone((payload) => {
      const mask = $('#update-mask');
      const modal = $('#update-modal');
      if (!mask || !modal) return;
      if ($('#update-version')) $('#update-version').textContent = `版本号：${(payload && payload.version) || ''}`;
      if ($('#update-notes')) $('#update-notes').textContent = String((payload && payload.notes) || '');
      mask.hidden = false;
      modal.hidden = false;
      void modal.offsetWidth;
      mask.classList.add('open');
      modal.classList.add('open');
    });
  }
  if ($('#update-close')) {
    $('#update-close').addEventListener('click', () => {
      const mask = $('#update-mask');
      const modal = $('#update-modal');
      if (!mask || !modal) return;
      mask.classList.remove('open');
      modal.classList.remove('open');
      window.setTimeout(() => { mask.hidden = true; modal.hidden = true; }, 200);
    });
  }
  // ---- 公告：系统通知由服务端下发，界面只展示未读列表 ----
  if (window.netana.onGoto) {
    window.netana.onGoto((payload) => {
      const page = String((payload && payload.page) || '');
      if (page === 'notice') {
        const ok = document.getElementById('notice-ok');
        if (ok && !document.getElementById('notice-modal').hidden) ok.click();
        switchPage('notice');
      }
    });
  }
  if (window.netana.onNoticeUnread) {
    window.netana.onNoticeUnread((payload) => applyNoticeItems(payload && payload.items));
  }
  if (window.netana.notice && window.netana.notice.list) {
    window.netana.notice.list().then((items) => applyNoticeItems(items)).catch(() => {});
  }
  if ($('#notice-view-close')) $('#notice-view-close').addEventListener('click', closeNoticeView);
  if ($('#notice-view-submit')) $('#notice-view-submit').addEventListener('click', submitNoticeView);
  if ($('#notice-view-mask')) $('#notice-view-mask').addEventListener('click', closeNoticeView);
  document.querySelectorAll('#notice-window .seg-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      noticeWindow = btn.dataset.win === 'all' ? 'all' : 'week';
      document.querySelectorAll('#notice-window .seg-btn').forEach((b) => b.classList.toggle('active', b === btn));
      loadNoticeList();
    });
  });

  // 心跳回包：称号 / 成就变了就更新档案卡片（服务端也会弹提示，这里只刷新界面）
  if (window.netana.onActivity) {
    window.netana.onActivity((payload) => {
      if (payload && payload.ok) renderProfileCard(payload);
    });
  }

  // ---- 水印开关（管理员） ----
  $('#watermark-save').addEventListener('click', async () => {
    const mode = $('#watermark-mode').value === 'off' ? 'off' : 'on';
    try {
      await window.netana.settings.setWatermark(mode);
      await initWatermark();
      flashStatus('live', mode === 'off' ? '水印已关闭' : '水印已开启');
    } catch (err) {
      flashStatus('error', `保存失败：${err.message}`);
    }
  });
  // ---- 勿扰模式（状态在服务端：存到期时间，到点自动结束）----
  if ($('#dnd-mode')) {
    $('#dnd-mode').addEventListener('change', () => {
      const hours = $('#dnd-hours');
      if (hours) hours.hidden = $('#dnd-mode').value !== 'custom';
    });
    // 小时输入框里按回车 = 点保存（避免以为"回车提交"了其实没提交）
    if ($('#dnd-hours')) {
      $('#dnd-hours').addEventListener('keydown', (event) => {
        if (event.key === 'Enter' && $('#dnd-save')) $('#dnd-save').click();
      });
    }
  }
  if ($('#dnd-save')) {
    $('#dnd-save').addEventListener('click', async () => {
      const mode = $('#dnd-mode').value || 'off';
      const rawHours = Number(($('#dnd-hours') || {}).value) || 0;
      const hoursVal = Math.max(1, Math.min(24, Math.round(rawHours || 1)));
      const minutes = Math.round(hoursVal * 60);
      // 本地先把「刚保存的选择」记下来：即使服务端回包缺字段，界面也立刻按新选择显示
      const localMinutes = mode === 'custom' ? minutes
        : (mode === '24h' ? 1440 : mode === '4h' ? 240 : mode === '1h' ? 60 : 0);
      lastDndMode = mode === 'off' ? '' : mode;
      try {
        const res = await window.netana.settings.setDnd(mode, mode === 'custom' ? minutes : 0);
        const dnd = (res && res.dnd) || {};
        const merged = {
          active: typeof dnd.active === 'boolean' ? dnd.active : mode !== 'off',
          until: String(dnd.until || ''),
          remainMinutes: Number(dnd.remainMinutes) || localMinutes,
          mode: String(dnd.mode || '') || (mode === 'off' ? 'off' : mode),
        };
        renderDndCard(merged);
        flashStatus('live', merged.active ? '勿扰已开启' : '勿扰已关闭');
        // 再按服务端真实状态刷一次：确保界面和服务器一致（重启后能显示对，这里也一定对）
        refreshDndCard();
        closeDndModal();
      } catch (err) {
        flashStatus('error', `保存失败：${err.message}`);
      }
    });
  }
  // ---- 勿扰模式 ---- 已在上面的 dnd-save 处理
  $('#custom-similar-btn').addEventListener('click', openCustomSimilar);
  $('#custom-append-btn').addEventListener('click', doCustomAppend);
  $('#custom-analyze-btn').addEventListener('click', analyzeCustomEvent);

  // 设置页控件
  $('#conn-save').addEventListener('click', saveConnectionSettings);
  $('#ssh-host-save').addEventListener('click', saveConnectionSettings);
  // API Key：卡片只显示状态，修改走弹窗（保存到本机，无需审核）
  if ($('#api-key-edit')) $('#api-key-edit').addEventListener('click', openApiKeyModal);
  if ($('#apikey-cancel')) $('#apikey-cancel').addEventListener('click', closeApiKeyModal);
  if ($('#apikey-mask')) $('#apikey-mask').addEventListener('click', closeApiKeyModal);
  if ($('#apikey-submit')) $('#apikey-submit').addEventListener('click', saveApiKey);
  // 设备名称：修改走弹窗，提交后进管理员审批
  if ($('#device-name-edit')) $('#device-name-edit').addEventListener('click', openRenameModal);
  if ($('#rename-cancel')) $('#rename-cancel').addEventListener('click', closeRenameModal);
  if ($('#rename-mask')) $('#rename-mask').addEventListener('click', closeRenameModal);
  if ($('#rename-submit')) $('#rename-submit').addEventListener('click', submitRename);
  // 勿扰模式：使用偏好行里的「设置」打开弹窗
  if ($('#dnd-edit')) $('#dnd-edit').addEventListener('click', openDndModal);
  if ($('#dnd-cancel')) $('#dnd-cancel').addEventListener('click', closeDndModal);
  if ($('#dnd-mask')) $('#dnd-mask').addEventListener('click', closeDndModal);
  // 只读展示行（设备名称 / 设备码 / API Key）：点上去不选中文字、不出亮边
  document.querySelectorAll('.settings-item .item-input').forEach((el) => {
    el.addEventListener('mousedown', (event) => event.preventDefault());
  });
// 复制按钮的"已复制"提示：把原始文案记在 dataset 上，
// 这样连续点两次也不会把「已复制」当成原文案，恢复回来还是「复制」
function flashCopiedLabel(btn) {
  if (!btn) return;
  if (!btn.dataset.label) btn.dataset.label = btn.textContent;
  if (btn._copiedTimer) window.clearTimeout(btn._copiedTimer);
  btn.textContent = '已复制';
  btn._copiedTimer = window.setTimeout(() => {
    btn.textContent = btn.dataset.label || '复制';
    btn._copiedTimer = null;
  }, 1200);
}

  // 复制设备码：走主进程剪贴板（页面全局禁用了选中，选不中也复制不了）
  // 内测群：点群号本身就是复制（不再单独摆复制按钮），点完不选中文字、不弹任何提示
  if ($('#qq-group')) {
    // 阻止 mousedown 默认行为，避免只读输入框出现蓝色选中焦点
    $('#qq-group').addEventListener('mousedown', (event) => event.preventDefault());
    $('#qq-group').addEventListener('click', async () => {
      const group = String($('#qq-group').value || '').trim();
      if (!group) { flashStatus('error', '群号还没就绪'); return; }
      const res = await window.netana.copyText(group);
      if (res && res.ok) return;
      flashStatus('error', `复制失败：${(res && res.error) || '未知原因'}`);
    });
  }
  // 版本号右边的「我要留言」：弹留言框，提交后服务端发到管理员邮箱（每台设备 24h 最多 5 条）
  if ($('#app-version-msg')) {
    $('#app-version-msg').addEventListener('click', openMessage);
  }
  if ($('#msg-cancel')) $('#msg-cancel').addEventListener('click', closeMessage);
  if ($('#msg-mask')) $('#msg-mask').addEventListener('click', closeMessage);
  if ($('#msg-send')) $('#msg-send').addEventListener('click', sendMessage);
  // 数据迁移：关于里的「数据迁移」行，弹窗填目标设备 + 理由，管理员审核后生效
  if ($('#migrate-link')) $('#migrate-link').addEventListener('click', openMigrateModal);
  if ($('#migrate-cancel')) $('#migrate-cancel').addEventListener('click', closeMigrateModal);
  if ($('#migrate-mask')) $('#migrate-mask').addEventListener('click', closeMigrateModal);
  if ($('#migrate-submit')) $('#migrate-submit').addEventListener('click', submitMigrate);
  if ($('#migrate-reason')) {
    $('#migrate-reason').addEventListener('keydown', (event) => {
      if (event.key === 'Enter') submitMigrate();
    });
  }
  // 系统维护：管理员设置维护时间段；锁定态终端弹「系统维护」提示
  if ($('#maint-edit')) $('#maint-edit').addEventListener('click', openMaintModal);
  if ($('#maint-cancel')) $('#maint-cancel').addEventListener('click', closeMaintModal);
  if ($('#maint-mask')) $('#maint-mask').addEventListener('click', closeMaintModal);
  if ($('#maint-submit')) $('#maint-submit').addEventListener('click', submitMaint);
  if ($('#maint-clear')) $('#maint-clear').addEventListener('click', clearMaint);
  if ($('#maint-start')) $('#maint-start').addEventListener('click', () => openMaintPicker('start'));
  if ($('#maint-end')) $('#maint-end').addEventListener('click', () => openMaintPicker('end'));
  if ($('#maint-prev')) {
    $('#maint-prev').addEventListener('click', () => {
      if (!maintCursor) return;
      maintCursor = maintCursor.m === 0 ? { y: maintCursor.y - 1, m: 11 } : { y: maintCursor.y, m: maintCursor.m - 1 };
      renderMaintCalendar();
    });
  }
  if ($('#maint-next')) {
    $('#maint-next').addEventListener('click', () => {
      if (!maintCursor) return;
      maintCursor = maintCursor.m === 11 ? { y: maintCursor.y + 1, m: 0 } : { y: maintCursor.y, m: maintCursor.m + 1 };
      renderMaintCalendar();
    });
  }
  ['maint-hour', 'maint-minute'].forEach((id) => {
    const input = $(`#${id}`);
    if (!input) return;
    const commit = () => { if (maintPickField) commitMaintPick(); };
    input.addEventListener('change', commit);
    input.addEventListener('blur', commit);
    input.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') { commit(); hideMaintPicker(); }
    });
  });
  // 点选择器以外的地方收起（字段本身除外：点字段是“切换/重开”）
  document.addEventListener('mousedown', (event) => {
    const picker = document.getElementById('maint-picker');
    if (!picker || picker.hidden) return;
    const target = event.target;
    if (picker.contains(target)) return;
    if (target && target.closest && target.closest('.maint-field')) return;
    hideMaintPicker();
  });
  if ($('#maintenance-close')) $('#maintenance-close').addEventListener('click', closeMaintenanceNotice);
  if ($('#maintenance-mask')) $('#maintenance-mask').addEventListener('click', closeMaintenanceNotice);
  $('#device-code-copy').addEventListener('click', async () => {
    const btn = $('#device-code-copy');
    const code = String($('#device-code').value || '').trim();
    if (!code || code === '—') { flashStatus('error', '设备码还没就绪'); return; }
    const res = await window.netana.copyText(code);
    if (res && res.ok) {
      flashCopiedLabel(btn);
    } else {
      flashStatus('error', `复制失败：${(res && res.error) || '未知原因'}`);
    }
  });
  // 查相似弹窗：关闭按钮 / 点遮罩 / Esc
  $('#similar-modal-close').addEventListener('click', closeSimilarModal);
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') closeSimilarModal();
  });

  // 手动选择其他事件：搜索框（输入即筛，点击结果加入已选）
  $('#manual-search').addEventListener('input', (event) => {
    renderManualDropdown(event.target.value);
    $('#manual-dropdown').style.display = '';
  });
  $('#manual-search').addEventListener('focus', () => {
    renderManualDropdown($('#manual-search').value);
    $('#manual-dropdown').style.display = '';
  });
  $('#manual-search').addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      $('#manual-dropdown').style.display = 'none';
    } else if (event.key === 'Enter') {
      const first = $('#manual-dropdown .pick-row');
      if (first) first.click();
    }
  });
  document.addEventListener('click', (event) => {
    if (!event.target.closest('.pick-select')) {
      $('#manual-dropdown').style.display = 'none';
    }
  });

  // 窗口缩放 / 拖动边框：合并到下一帧统一重排图表，避免拖动过程中的拉伸错位。
  // 最大化/还原的缩放动画期间跳过逐帧重排（每帧 resize 4 个图表既卡又容易闪），
  // 等主进程发来动画结束再统一重排一次。
  window.addEventListener('resize', () => {
    if (windowAnimating) return;
    resizeCharts();
    // 任务监控上下两张表的列宽是"上面量、下面跟"：窗口一改宽就要重新同步一次
    if (currentPage === 'monitor') syncMonitorFailColumns();
  });
  if (window.netana.onWinAnimating) {
    window.netana.onWinAnimating((payload) => {
      windowAnimating = !!(payload && payload.active);
      if (!windowAnimating) resizeCharts();      // 动画结束：按最终尺寸重排一次
    });
  }

  // 首屏数据由主进程 SWR 推送（本地缓存 → 实时），这里不自己再请求一遍默认查询：
  // 同一份默认数据拉两次会让首屏重绘两次，图表从零重新动画，看起来就是启动后闪一下。
  // 先把「最终布局」占好（窗口此刻还没显示，用户看不到骨架条，数据一到就被真实内容替换）；
  // 万一推送始终没来（主进程异常），3 秒后兜底自己拉一次。
  renderMetricsPlaceholder('metrics-dash', ['最新批次条目', '累计记录', '采集批次', '覆盖数据源']);
  const boardBox = $('#board-rows');
  if (boardBox && !boardBox.querySelector('.row')) renderListSkeleton(boardBox, 8);
  window.setTimeout(() => {
    if (!dashboard) loadDashboard();
  }, 3000);
});

