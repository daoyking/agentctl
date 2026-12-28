const state = {
  snapshot: null,
  view: 'overview',
  selectedAgent: null,
  agentDetail: null,
  selectedRun: null,
  logStream: 'stdout',
  stressReport: null,
  routeDecision: null,
};

const VIEW_LABELS = {
  overview: ['总览与调度', '本机 Agent 态势'],
  agents: ['Agent 注册表', '能力发现与路由模拟'],
  runs: ['运行与日志', '执行轨迹与输出'],
  stress: ['压力与告警', '资源预算与确定性压测'],
  plans: ['计划与批次', '分发回放与并发汇总'],
};

const STRESS_FIELDS = [
  ['tasks', '任务数', 24],
  ['concurrency', '并发槽', 4],
  ['budgetMb', '内存预算 MB', 4096],
  ['waitTimeoutMs', '等待超时 ms', 200],
  ['holdMs', '单任务耗时 ms', 6],
  ['warnRatio', '告警阈值 warn', 0.75],
  ['criticalRatio', '告警阈值 critical', 0.9],
  ['seed', '随机种子', 42],
];

const esc = (v) =>
  String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const $ = (sel) => document.querySelector(sel);
const fmtNum = (n) => (typeof n === 'number' ? n.toLocaleString('zh-CN') : '-');
const fmtTime = (iso) => (iso ? new Date(iso).toLocaleString('zh-CN', { hour12: false }) : '-');
const shortId = (id) => (id && id.length > 20 ? id.slice(0, 10) + '…' + id.slice(-6) : id || '-');

async function api(path, options = {}) {
  const res = await fetch(path, {
    headers: { 'content-type': 'application/json' },
    ...options,
  });
  const type = res.headers.get('content-type') || '';
  if (!res.ok) {
    const msg = type.includes('json') ? (await res.json()).error : await res.text();
    throw new Error(msg || `HTTP ${res.status}`);
  }
  return type.includes('json') ? res.json() : res.text();
}

let toastTimer;
function toast(msg) {
  const el = $('#toast');
  el.textContent = msg;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (el.hidden = true), 3200);
}

function badge(text, tone = '') {
  return `<span class="badge ${tone}">${esc(text)}</span>`;
}

function healthTone(h) {
  return h === 'online' ? 'ok' : h === 'offline' ? 'crit' : h === 'degraded' ? 'warn' : 'muted';
}

function pressureTone(p) {
  return p === 'critical' ? 'crit' : p === 'warning' ? 'warn' : 'ok';
}

function meter(label, value, ratio) {
  const pct = Math.max(0, Math.min(100, Math.round((ratio || 0) * 100)));
  const tone = pct >= 90 ? 'crit' : pct >= 75 ? 'warn' : '';
  return `<div class="meter-row">
    <div class="meter-top"><span>${esc(label)}</span><span class="mono">${esc(value)} · ${pct}%</span></div>
    <div class="meter-track"><div class="meter-fill ${tone}" style="width:${pct}%"></div></div>
  </div>`;
}

// ── Overview ──────────────────────────────────────────────────────────────────
function renderOverview() {
  const s = state.snapshot;
  if (!s) return;
  const st = s.scheduler;
  const counts = s.counts || {};
  const kpis = [
    { label: '已注册 Agent', value: fmtNum(s.total), foot: `online ${counts.online || 0} · offline ${counts.offline || 0} · disabled ${counts.disabled || 0}`, accent: 'var(--cyan)' },
    { label: '调度压力', value: esc(st.pressure), foot: `综合评分 ${Math.round((st.pressureScore || 0) * 100)}% · 阈值 ${s.budgetMb}MB`, accent: st.pressure === 'critical' ? 'var(--crit)' : st.pressure === 'warning' ? 'var(--warn)' : 'var(--ok)' },
    { label: '峰值并发 / 内存', value: `${st.peakActiveCount}/${st.maxConcurrency}`, foot: `峰值内存 ${fmtNum(st.peakUsedMemMb)} MB · 峰值队列 ${st.peakWaiters}`, accent: 'var(--indigo)' },
    { label: '告警 / 拒绝 / 超时', value: `${st.alerts.total}/${st.rejections}/${st.timeouts}`, foot: `warn ${st.alerts.warning} · critical ${st.alerts.critical} · 总获取 ${fmtNum(st.totalAcquired)}`, accent: 'var(--warn)' },
  ];
  $('#kpi-grid').innerHTML = kpis
    .map((k) => `<div class="kpi" style="--accent:${k.accent}">
      <div class="kpi-label">${k.label}</div>
      <div class="kpi-value">${k.value}</div>
      <div class="kpi-foot">${esc(k.foot)}</div>
    </div>`)
    .join('');

  $('#pressure-badge').className = `badge ${pressureTone(st.pressure)}`;
  $('#pressure-badge').textContent = st.pressure;
  $('#pressure-panel').innerHTML =
    meter('并发槽占用', `${st.activeCount} / ${st.maxConcurrency}`, st.concurrencyRatio) +
    meter('内存预算占用', `${fmtNum(st.usedMemMb)} / ${fmtNum(st.budgetMb)} MB`, st.budgetRatio) +
    meter('物理空闲内存压力', `${fmtNum(st.freeMemMb)} MB 空闲 · 保留 ${st.minFreeMemMb} MB`, st.freeMemRatio) +
    `<div class="stat-grid">
      <div class="stat"><div class="stat-k">等待队列</div><div class="stat-v">${st.waiters}</div></div>
      <div class="stat"><div class="stat-k">平均等待</div><div class="stat-v">${fmtNum(st.avgWaitMs)} ms</div></div>
      <div class="stat"><div class="stat-k">等待超时</div><div class="stat-v">${st.timeouts}</div></div>
      <div class="stat"><div class="stat-k">资源拒绝</div><div class="stat-v">${st.rejections}</div></div>
      <div class="stat"><div class="stat-k">总获取次数</div><div class="stat-v">${fmtNum(st.totalAcquired)}</div></div>
      <div class="stat"><div class="stat-k">等待超时阈值</div><div class="stat-v">${fmtNum(st.waitTimeoutMs)} ms</div></div>
    </div>`;

  const alerts = s.alerts || [];
  $('#alert-count').textContent = `${alerts.length} 条`;
  $('#alert-panel').innerHTML = alerts.length
    ? `<div class="timeline">${alerts
        .slice(-30)
        .reverse()
        .map(
          (a) => `<div class="alert-item ${a.level === 'critical' ? 'crit' : ''}">
            <div class="alert-head"><span>${esc(a.level.toUpperCase())} · ${esc(a.code)}</span><span class="muted">${fmtTime(a.at)}</span></div>
            <div class="alert-msg">${esc(a.message)}</div>
          </div>`
        )
        .join('')}</div>`
    : '<div class="empty">暂无告警。调度器压力正常，或运行一次压测触发阈值告警。</div>';

  const runs = (s.runs || []).slice(0, 8);
  $('#recent-runs').innerHTML = runsTable(runs, true);
}

// ── Agents ────────────────────────────────────────────────────────────────────
function renderAgentFilters() {
  const adapters = [...new Set((state.snapshot?.agents || []).map((a) => a.adapter))].sort();
  const sel = $('#agent-adapter');
  const current = sel.value;
  sel.innerHTML = '<option value="">全部 Adapter</option>' + adapters.map((a) => `<option value="${esc(a)}">${esc(a)}</option>`).join('');
  sel.value = current;
}

function renderAgentTable() {
  const q = ($('#agent-search').value || '').toLowerCase().trim();
  const health = $('#agent-health').value;
  const adapter = $('#agent-adapter').value;
  const agents = (state.snapshot?.agents || []).filter((a) => {
    if (health && a.health !== health) return false;
    if (adapter && a.adapter !== adapter) return false;
    if (q && ![a.id, a.displayName, a.endpoint, a.sourceRef, ...a.capabilities].join(' ').toLowerCase().includes(q)) return false;
    return true;
  });
  $('#agent-count').textContent = `${agents.length} / ${state.snapshot?.total || 0}`;
  $('#agent-table').innerHTML = `<table>
    <thead><tr><th>ID</th><th>名称</th><th>Adapter</th><th>Health</th><th>能力</th><th>内存 MB</th><th>来源</th></tr></thead>
    <tbody>${agents
      .map(
        (a) => `<tr class="clickable ${state.selectedAgent === a.id ? 'selected' : ''}" data-agent="${esc(a.id)}">
          <td class="code">${esc(a.id)}</td>
          <td>${esc(a.displayName || '-')}</td>
          <td><span class="tag cyan">${esc(a.adapter)}</span></td>
          <td>${badge(a.health, healthTone(a.health))}</td>
          <td>${a.capabilities.slice(0, 3).map((c) => `<span class="tag">${esc(c)}</span>`).join('')}${a.capabilities.length > 3 ? `<span class="muted">+${a.capabilities.length - 3}</span>` : ''}</td>
          <td class="mono">${fmtNum(a.memEstimateMb)}</td>
          <td class="mono muted">${esc(a.source)}</td>
        </tr>`
      )
      .join('') || '<tr><td colspan="7"><div class="empty">没有匹配的 Agent</div></td></tr>'}</tbody>
  </table>`;
  $('#agent-table').querySelectorAll('tr[data-agent]').forEach((tr) =>
    tr.addEventListener('click', () => selectAgent(tr.dataset.agent))
  );
}

async function selectAgent(id) {
  state.selectedAgent = id;
  renderAgentTable();
  $('#agent-detail').innerHTML = '<div class="empty">加载中…</div>';
  try {
    const detail = await api(`/api/agents/${encodeURIComponent(id)}`);
    state.agentDetail = detail;
    renderAgentDetail();
  } catch (e) {
    $('#agent-detail').innerHTML = `<div class="empty">加载失败：${esc(e.message)}</div>`;
  }
}

function renderAgentDetail() {
  const d = state.agentDetail;
  if (!d) return;
  const a = d.agent;
  const caps = state.snapshot?.capabilities || [];
  $('#agent-detail').innerHTML = `
    <div class="detail-kv">
      <div class="k">ID</div><div class="v">${esc(a.id)}</div>
      <div class="k">显示名</div><div class="v">${esc(a.displayName || '-')}</div>
      <div class="k">Adapter / Source</div><div class="v">${esc(a.adapter)} · ${esc(a.source)}</div>
      <div class="k">Endpoint</div><div class="v">${esc(a.endpoint)}</div>
      <div class="k">Health</div><div class="v">${badge(a.health, healthTone(a.health))}</div>
      <div class="k">Capabilities</div><div class="v">${a.capabilities.map((c) => `<span class="tag">${esc(c)}</span>`).join('') || '-'}</div>
      <div class="k">资源画像</div><div class="v">${fmtNum(a.memEstimateMb)} MB · 并发 ${a.maxConcurrency} · 冷启动 ${a.coldStartMs} ms</div>
      <div class="k">成本 / 优先级</div><div class="v">${esc(a.costTier)} · ${a.priority}</div>
      <div class="k">探针 / 运行</div><div class="v">${d.probes.length} 条探针 · 最近 ${d.runs.length} 次运行</div>
    </div>
    <div class="route-box">
      <h3>路由模拟（永远 dry-run）</h3>
      <div class="form-grid">
        <div class="field"><label>所需能力</label>
          <select class="select" id="route-cap"><option value="">不限</option>${caps.map((c) => `<option value="${esc(c)}">${esc(c)}</option>`).join('')}</select>
        </div>
        <div class="field"><label>内存预算上限 MB</label><input class="input" id="route-budget" type="number" value="${a.memEstimateMb || 2048}" /></div>
      </div>
      <div class="form-actions">
        <button class="btn btn-primary" id="btn-route">计算路由</button>
        <span class="muted">按能力匹配、健康、成本、资源与负载确定性打分</span>
      </div>
      <div id="route-result"></div>
    </div>`;
  $('#btn-route').addEventListener('click', runRoute);
  if (state.routeDecision) renderRouteDecision(state.routeDecision);
}

async function runRoute() {
  const capability = $('#route-cap').value;
  const budget = Number($('#route-budget').value);
  try {
    const decision = await api('/api/route', {
      method: 'POST',
      body: JSON.stringify({
        capabilities: capability ? [capability] : [],
        ...(budget > 0 ? { maxBudgetMb: budget } : {}),
      }),
    });
    state.routeDecision = decision;
    renderRouteDecision(decision);
  } catch (e) {
    $('#route-result').innerHTML = `<div class="empty">${esc(e.message)}</div>`;
  }
}

function renderRouteDecision(d) {
  const winner = d.selectedAgentId || '-';
  const ranked = Array.isArray(d.ranked) ? d.ranked : [];
  const excluded = ranked.filter((r) => r.excluded).length;
  const top = ranked.slice(0, 8);
  $('#route-result').innerHTML = `<div style="margin-top:12px">
    <div class="detail-kv">
      <div class="k">选中 Agent</div><div class="v">${esc(winner)}</div>
      <div class="k">排除数</div><div class="v">${excluded} / ${ranked.length}</div>
    </div>
    <table><thead><tr><th>#</th><th>Agent</th><th>得分</th><th>依据 / 排除原因</th></tr></thead><tbody>
      ${top
        .map(
          (r, i) => `<tr>
            <td class="mono">${i + 1}</td>
            <td class="code">${esc(r.agent?.id || '-')}</td>
            <td class="mono">${r.excluded ? '—' : (r.score?.total ?? 0).toFixed(1)}</td>
            <td>${
              r.excluded
                ? `<span class="tag crit">${esc(r.excludeReason || 'excluded')}</span>`
                : (r.reasons || []).map((x) => `<span class="tag teal">${esc(x)}</span>`).join('')
            }</td>
          </tr>`
        )
        .join('') || '<tr><td colspan="4"><div class="empty">无可用候选</div></td></tr>'}
    </tbody></table>
  </div>`;
}

// ── Runs ──────────────────────────────────────────────────────────────────────
function runsTable(runs, compact = false) {
  if (!runs || !runs.length) return '<div class="empty">暂无运行记录。</div>';
  return `<table>
    <thead><tr><th>Run</th><th>Agent</th><th>Exit</th><th>耗时</th><th>峰值内存</th><th>开始时间</th></tr></thead>
    <tbody>${runs
      .map(
        (r) => `<tr class="clickable ${state.selectedRun === r.id ? 'selected' : ''}" data-run="${esc(r.id)}">
          <td class="code">${esc(shortId(r.id))}</td>
          <td class="code">${esc(r.agentId)}</td>
          <td>${badge(r.exitCode === 0 ? 'ok' : r.exitCode ?? 'running', r.exitCode === 0 ? 'ok' : r.exitCode == null ? '' : 'crit')}</td>
          <td class="mono">${fmtNum(r.durationMs)} ms</td>
          <td class="mono">${r.memPeakMb != null ? fmtNum(r.memPeakMb) + ' MB' : '-'}</td>
          <td class="mono muted">${compact ? fmtTime(r.startedAt).slice(5) : fmtTime(r.startedAt)}</td>
        </tr>`
      )
      .join('')}</tbody>
  </table>`;
}

function renderRuns() {
  const runs = state.snapshot?.runs || [];
  $('#run-count').textContent = `${runs.length} 条`;
  $('#run-table').innerHTML = runsTable(runs);
  $('#run-table').querySelectorAll('tr[data-run]').forEach((tr) =>
    tr.addEventListener('click', () => selectRun(tr.dataset.run))
  );
}

async function selectRun(runId) {
  state.selectedRun = runId;
  renderRuns();
  await loadLog();
}

async function loadLog() {
  if (!state.selectedRun) return;
  $('#log-view').textContent = '加载中…';
  try {
    const text = await api(`/api/logs?runId=${encodeURIComponent(state.selectedRun)}&stream=${state.logStream}`);
    $('#log-view').textContent = text || '(空输出)';
  } catch (e) {
    $('#log-view').textContent = `加载失败: ${e.message}`;
  }
}

// ── Stress ────────────────────────────────────────────────────────────────────
const PRESETS = {
  '轻量通过': { tasks: 12, concurrency: 3, budgetMb: 4096, waitTimeoutMs: 500, holdMs: 4 },
  '高竞争排队': { tasks: 60, concurrency: 3, budgetMb: 2048, waitTimeoutMs: 120, holdMs: 8 },
  '预算边界告警': { tasks: 40, concurrency: 4, budgetMb: 1024, waitTimeoutMs: 60, holdMs: 6, warnRatio: 0.6, criticalRatio: 0.8 },
};

function renderStressForm() {
  $('#stress-form').innerHTML = `<div class="form-grid">
    ${STRESS_FIELDS.map(
      ([key, label, def]) => `<div class="field"><label>${esc(label)}</label><input class="input" type="number" step="any" name="${key}" value="${def}" /></div>`
    ).join('')}
  </div>
  <div class="form-actions">
    <button class="btn btn-primary" id="btn-stress">运行压测</button>
    ${Object.keys(PRESETS).map((k) => `<button class="preset" data-preset="${esc(k)}">${esc(k)}</button>`).join('')}
  </div>`;
  $('#btn-stress').addEventListener('click', runStress);
  $('#stress-form').querySelectorAll('[data-preset]').forEach((btn) =>
    btn.addEventListener('click', () => {
      const p = PRESETS[btn.dataset.preset];
      for (const [k, v] of Object.entries(p)) {
        const el = $(`#stress-form [name="${k}"]`);
        if (el) el.value = v;
      }
      toast(`已载入预设「${btn.dataset.preset}」`);
    })
  );
}

function stressValues() {
  const out = {};
  for (const [key] of STRESS_FIELDS) {
    const raw = $(`#stress-form [name="${key}"]`)?.value;
    if (raw !== '' && raw !== undefined) out[key] = Number(raw);
  }
  return out;
}

async function runStress() {
  const btn = $('#btn-stress');
  btn.disabled = true;
  btn.textContent = '运行中…';
  try {
    const { report } = await api('/api/stress', {
      method: 'POST',
      body: JSON.stringify(stressValues()),
    });
    state.stressReport = report;
    renderStressReport(report);
    toast(`压测完成：${report.succeeded}/${report.totalTasks} 成功 · ${report.alerts.total} 条告警`);
    await loadSnapshot({ quiet: true });
  } catch (e) {
    toast(`压测失败：${e.message}`);
  } finally {
    btn.disabled = false;
    btn.textContent = '运行压测';
  }
}

function renderStressReport(r) {
  const badgeTone = r.passed ? 'ok' : 'crit';
  $('#stress-status').className = `badge ${badgeTone}`;
  $('#stress-status').textContent = r.passed ? 'PASSED' : 'DEGRADED';
  const ps = r.pressureSamples || {};
  const totalSamples = Math.max(1, (ps.normal || 0) + (ps.warning || 0) + (ps.critical || 0));
  const bar = (name, key, tone = '') => {
    const v = ps[key] || 0;
    const h = Math.max(4, Math.round((v / totalSamples) * 70));
    return `<div class="pbar-wrap"><div class="pbar ${tone}" style="height:${h}px"></div><div class="pbar-val">${v}</div><div class="pbar-label">${name}</div></div>`;
  };
  $('#stress-report').innerHTML = `
    <div class="report-grid">
      <div class="stat"><div class="stat-k">成功 / 总任务</div><div class="stat-v">${r.succeeded} / ${r.totalTasks}</div></div>
      <div class="stat"><div class="stat-k">超时 / 失败</div><div class="stat-v">${r.timedOut} / ${r.failed}</div></div>
      <div class="stat"><div class="stat-k">峰值并发</div><div class="stat-v">${r.peakConcurrency} / ${r.options.concurrency}</div></div>
      <div class="stat"><div class="stat-k">峰值内存</div><div class="stat-v">${fmtNum(r.peakUsedMemMb)} MB</div></div>
      <div class="stat"><div class="stat-k">峰值队列</div><div class="stat-v">${r.peakWaiters}</div></div>
      <div class="stat"><div class="stat-k">平均 / 最大等待</div><div class="stat-v">${fmtNum(r.avgWaitMs)} / ${fmtNum(r.maxWaitMs)} ms</div></div>
      <div class="stat"><div class="stat-k">资源拒绝</div><div class="stat-v">${r.rejections}</div></div>
      <div class="stat"><div class="stat-k">告警总数</div><div class="stat-v">${r.alerts.total} (${r.alerts.warning}W / ${r.alerts.critical}C)</div></div>
    </div>
    <div class="muted" style="font-size:11px;margin-bottom:4px">压力采样分布（${totalSamples} 次 · ${r.durationMs}ms）</div>
    <div class="pressure-bars">${bar('normal', 'normal')}${bar('warning', 'warning', 'warn')}${bar('critical', 'critical', 'crit')}</div>
    <div class="detail-kv" style="margin-top:14px">
      <div class="k">告警码</div><div class="v">${(r.alertCodes || []).map((c) => `<span class="tag warn">${esc(c)}</span>`).join('') || '-'}</div>
      <div class="k">预算 / 超时</div><div class="v">${r.options.budgetMb} MB · ${r.options.waitTimeoutMs} ms · seed ${r.options.seed}</div>
    </div>`;
}

function renderStressHistory() {
  const list = state.snapshot?.stressReports || [];
  $('#stress-history').innerHTML = `<table>
    <thead><tr><th>报告 ID</th><th>任务</th><th>并发</th><th>预算 MB</th><th>成功</th><th>超时</th><th>告警</th><th>压力分布 (N/W/C)</th></tr></thead>
    <tbody>${list
      .map((r) => {
        const ps = r.pressureSamples || {};
        return `<tr class="clickable" data-report="${esc(r.id)}">
          <td class="code">${esc(r.id)}</td><td class="mono">${r.options?.tasks ?? r.totalTasks ?? '-'}</td>
          <td class="mono">${r.options?.concurrency ?? '-'}</td><td class="mono">${r.options?.budgetMb ?? '-'}</td>
          <td class="mono">${r.succeeded ?? '-'}</td><td class="mono">${r.timedOut ?? '-'}</td>
          <td class="mono">${r.alerts?.total ?? '-'}</td>
          <td class="mono">${ps.normal ?? 0}/${ps.warning ?? 0}/${ps.critical ?? 0}</td>
        </tr>`;
      })
      .join('') || '<tr><td colspan="8"><div class="empty">暂无已保存的压测报告</div></td></tr>'}</tbody>
  </table>`;
  $('#stress-history').querySelectorAll('tr[data-report]').forEach((tr) =>
    tr.addEventListener('click', async () => {
      try {
        const data = await api(`/api/stress-reports/${encodeURIComponent(tr.dataset.report)}`);
        renderStressReport(data.report ?? data);
        toast(`已载入 ${tr.dataset.report}`);
      } catch (e) {
        toast(`加载失败：${e.message}`);
      }
    })
  );
}

// ── Plans / Batches ───────────────────────────────────────────────────────────
function renderPlans() {
  const plans = state.snapshot?.plans || [];
  const batches = state.snapshot?.batches || [];
  $('#plan-count').textContent = `${plans.length} 个`;
  $('#batch-count').textContent = `${batches.length} 个`;
  $('#plan-table').innerHTML = `<table>
    <thead><tr><th>Plan ID</th><th>标题</th><th>阶段</th><th>创建时间</th></tr></thead>
    <tbody>${plans
      .map(
        (p) => `<tr class="clickable" data-json='${esc(JSON.stringify({ type: 'plan', id: p.id }))}'>
          <td class="code">${esc(shortId(p.id))}</td><td>${esc(p.title)}</td>
          <td class="mono">${p.phases}</td><td class="mono muted">${fmtTime(p.createdAt)}</td>
        </tr>`
      )
      .join('') || '<tr><td colspan="4"><div class="empty">暂无分发计划</div></td></tr>'}</tbody>
  </table>`;
  $('#batch-table').innerHTML = `<table>
    <thead><tr><th>Batch ID</th><th>状态</th><th>成功 / 总数</th><th>峰值</th></tr></thead>
    <tbody>${batches
      .map(
        (b) => `<tr class="clickable" data-json='${esc(JSON.stringify({ type: 'batch', id: b.id }))}'>
          <td class="code">${esc(shortId(b.id))}</td>
          <td>${badge(b.status || (b.passed === false ? 'failed' : 'passed'), b.status === 'failed' || b.passed === false ? 'crit' : 'ok')}</td>
          <td class="mono">${b.succeeded ?? '-'} / ${b.total ?? b.tasks ?? '-'}</td>
          <td class="mono">${b.peakActiveCount ?? '-'} / ${b.peakUsedMemMb ?? '-'} MB</td>
        </tr>`
      )
      .join('') || '<tr><td colspan="4"><div class="empty">暂无并发批次</div></td></tr>'}</tbody>
  </table>`;
  document.querySelectorAll('#view-plans tr[data-json]').forEach((tr) =>
    tr.addEventListener('click', async () => {
      const meta = JSON.parse(tr.dataset.json);
      try {
        const data = await api(`/api/${meta.type === 'plan' ? 'plans' : 'batches'}/${encodeURIComponent(meta.id)}`);
        $('#json-view').textContent = JSON.stringify(data, null, 2);
      } catch (e) {
        $('#json-view').textContent = `加载失败：${e.message}`;
      }
    })
  );
}

// ── Shell ─────────────────────────────────────────────────────────────────────
function switchView(view) {
  state.view = view;
  document.querySelectorAll('.nav-item').forEach((b) => b.classList.toggle('active', b.dataset.view === view));
  document.querySelectorAll('.view').forEach((v) => v.classList.toggle('active', v.id === `view-${view}`));
  const [label, title] = VIEW_LABELS[view] || [view, view];
  $('#view-label').textContent = label;
  $('#view-title').textContent = title;
}

async function loadSnapshot({ quiet = false } = {}) {
  try {
    state.snapshot = await api('/api/snapshot');
    $('#updated-at').textContent = `更新 ${new Date(state.snapshot.generatedAt).toLocaleTimeString('zh-CN', { hour12: false })}`;
    renderOverview();
    renderAgentFilters();
    renderAgentTable();
    if (state.selectedAgent && state.agentDetail) renderAgentDetail();
    renderRuns();
    if (state.selectedRun) await loadLog();
    renderStressHistory();
    renderPlans();
    if (!quiet) toast('数据已刷新');
  } catch (e) {
    if (!quiet) toast(`刷新失败：${e.message}`);
  }
}

async function doScan() {
  const btn = $('#btn-scan');
  btn.disabled = true;
  btn.textContent = '扫描中…';
  try {
    const r = await api('/api/scan', { method: 'POST', body: '{}' });
    toast(`扫描完成：+${r.diff?.added?.length || 0} 新增 · ~${r.diff?.changed?.length || 0} 变更`);
    await loadSnapshot({ quiet: true });
  } catch (e) {
    toast(`扫描失败：${e.message}`);
  } finally {
    btn.disabled = false;
    btn.textContent = '重新扫描';
  }
}

function bind() {
  $('#nav').addEventListener('click', (e) => {
    const btn = e.target.closest('.nav-item');
    if (btn) switchView(btn.dataset.view);
  });
  document.querySelectorAll('[data-goto]').forEach((b) =>
    b.addEventListener('click', () => switchView(b.dataset.goto))
  );
  $('#btn-refresh').addEventListener('click', () => loadSnapshot());
  $('#btn-scan').addEventListener('click', doScan);
  $('#agent-search').addEventListener('input', renderAgentTable);
  $('#agent-health').addEventListener('change', renderAgentTable);
  $('#agent-adapter').addEventListener('change', renderAgentTable);
  $('#log-stream').addEventListener('click', (e) => {
    const btn = e.target.closest('.seg-btn');
    if (!btn) return;
    document.querySelectorAll('.seg-btn').forEach((b) => b.classList.toggle('active', b === btn));
    state.logStream = btn.dataset.stream;
    loadLog();
  });
  $('#side-address').textContent = location.host;
}

bind();
renderStressForm();
loadSnapshot({ quiet: true });
