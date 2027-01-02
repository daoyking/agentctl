const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

async function api(path, init = {}) {
  const res = await fetch(path, {
    ...init,
    headers: init.body ? { 'content-type': 'application/json', ...(init.headers || {}) } : init.headers,
  });
  const text = await res.text();
  let data;
  try { data = JSON.parse(text); } catch { data = text; }
  if (!res.ok) throw new Error(typeof data === 'object' && data?.error ? data.error : `HTTP ${res.status}`);
  return data;
}

let toastTimer;
function toast(msg, isErr = false) {
  const el = $('#toast');
  el.textContent = msg;
  el.className = 'toast show' + (isErr ? ' err' : '');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.className = 'toast'; }, 3200);
}

const state = {
  view: 'workspace',
  policy: 'local-first',
  snapshot: null,
  models: null,
  providers: [],
  sessions: [],
  metrics: null,
  approvals: [],
  calibration: null,
  activeSession: null,
  lastDecision: null,
  busy: false,
  compareBusy: false,
  contextOpen: true,
};

function badge(text, kind = '') {
  return `<span class="tag ${kind}">${esc(text)}</span>`;
}
function fmtTime(iso) {
  if (!iso) return '-';
  try { return new Date(iso).toLocaleString('zh-CN', { hour12: false }); } catch { return iso; }
}
function fmtSize(mb) {
  return mb ? (mb >= 1024 ? `${(mb / 1024).toFixed(1)}GB` : `${mb}MB`) : '-';
}
function shortId(id, n = 16) {
  return id && id.length > n ? id.slice(0, n) + '…' : id || '-';
}

function setView(view) {
  state.view = view;
  $$('.nav-item').forEach((b) => b.classList.toggle('active', b.dataset.view === view));
  $$('.view').forEach((v) => v.classList.toggle('active', v.id === `view-${view}`));
  const titles = {
    workspace: ['UNIFIED LOCAL-FIRST ENTRY', '任务工作台'],
    agents: ['LOCAL AGENT REGISTRY', '本机 Agent'],
    models: ['LOCAL-FIRST MODEL LAYER', '模型库与云接入'],
    compare: ['LOCAL VS CLOUD TELEMETRY', '本地 / 云实时对比'],
    governance: ['APPROVAL & CALIBRATION', '审批与决策校准'],
    ops: ['SCHEDULER & OBSERVABILITY', '调度与运维'],
  };
  $('#view-eyebrow').textContent = titles[view][0];
  $('#view-title').textContent = titles[view][1];
  if (view === 'agents') renderAgents();
  if (view === 'models') renderModels();
  if (view === 'compare') loadMetrics();
  if (view === 'governance') loadGovernance();
  if (view === 'ops') renderOps();
}

async function refreshAll() {
  const [snapshot, models, providers, sessions, metrics, approvals, calibration] = await Promise.all([
    api('/api/snapshot'),
    api(`/api/models?policy=${encodeURIComponent(state.policy)}`),
    api('/api/providers'),
    api('/api/sessions'),
    api('/api/metrics').catch(() => null),
    api('/api/approvals').catch(() => []),
    api('/api/calibration').catch(() => null),
  ]);
  state.snapshot = snapshot;
  state.models = models;
  state.providers = providers;
  state.sessions = sessions;
  if (metrics) state.metrics = metrics;
  state.approvals = approvals;
  if (calibration) state.calibration = calibration;
  renderSelectors();
  renderSessions();
  renderContext();
  renderRailMeta();
  if (state.view === 'agents') renderAgents();
  if (state.view === 'models') renderModels();
  if (state.view === 'compare') renderCompare();
  if (state.view === 'governance') renderGovernance();
  if (state.view === 'ops') renderOps();
}

function renderRailMeta() {
  const s = state.snapshot;
  if (!s) return;
  const localModels = state.models?.models?.filter((m) => m.local).length ?? 0;
  const cloudModels = state.models?.models?.filter((m) => !m.local).length ?? 0;
  $('#rail-meta').textContent = `${s.total} agents · ${localModels} 本地 / ${cloudModels} 云模型`;
  $('#rail-status').textContent = `调度预算 ${s.budgetMb}MB`;
}

function renderSelectors() {
  const models = state.models?.models ?? [];
  const local = models.filter((m) => m.local);
  const cloud = models.filter((m) => !m.local);
  const selModel = $('#sel-model');
  const prevModel = selModel.value;
  const opt = (m) => `<option value="${esc(m.id)}">${esc(m.name)} · ${m.local ? '本地' : '云'}${m.sizeMb ? ` · ${fmtSize(m.sizeMb)}` : ''}${m.loaded ? ' · 已加载' : ''}</option>`;
  selModel.innerHTML =
    `<option value="">自动（本地优先）</option>` +
    (local.length ? `<optgroup label="本机模型">${local.map(opt).join('')}</optgroup>` : '') +
    (cloud.length ? `<optgroup label="云模型">${cloud.map(opt).join('')}</optgroup>` : '');
  if ([...selModel.options].some((o) => o.value === prevModel)) selModel.value = prevModel;

  const agents = (state.snapshot?.agents ?? []).filter((a) => a.enabled && a.health !== 'offline');
  const selAgent = $('#sel-agent');
  const prevAgent = selAgent.value;
  selAgent.innerHTML =
    `<option value="">自动路由（${agents.length} 可用）</option>` +
    agents.map((a) => `<option value="${esc(a.id)}">${esc(a.displayName || a.id)} · ${esc(a.adapter)}</option>`).join('');
  if ([...selAgent.options].some((o) => o.value === prevAgent)) selAgent.value = prevAgent;

  const capSel = $('#route-capability');
  const prevCap = capSel.value;
  capSel.innerHTML = `<option value="">任意能力</option>` +
    (state.snapshot?.capabilities ?? []).map((c) => `<option value="${esc(c)}">${esc(c)}</option>`).join('');
  if (prevCap) capSel.value = prevCap;

  updateComposerHint();
}

function updateComposerHint() {
  const modelId = $('#sel-model').value;
  const agentId = $('#sel-agent').value;
  const mode = $('#sel-mode').value;
  const side = $('#sel-side-effects').value;
  const bits = [state.policy === 'local-first' ? '本地优先' : state.policy, mode === 'auto' ? '自动路由' : mode];
  if (modelId) bits.push(`模型 ${modelId.split(':').pop()}`);
  if (agentId) bits.push(`执行器 ${agentId}`);
  if (side !== 'none') bits.push(`副作用 ${side}`);
  $('#composer-hint').textContent = bits.join(' · ');
}

function renderSessions() {
  const list = $('#session-list');
  if (!state.sessions.length) {
    list.innerHTML = '<div class="empty small">尚无会话，点击「新任务」开始</div>';
    return;
  }
  list.innerHTML = state.sessions.map((s) => `
    <div class="session-item ${state.activeSession?.id === s.id ? 'active' : ''}" data-id="${esc(s.id)}">
      <span class="session-title" title="${esc(s.title)}">${esc(s.title)}</span>
      <button class="session-del" data-del="${esc(s.id)}" title="删除会话">×</button>
    </div>
  `).join('');
  $$('.session-item', list).forEach((el) => {
    el.addEventListener('click', async (e) => {
      if (e.target.dataset.del) return;
      await loadSession(el.dataset.id);
    });
  });
  $$('.session-del', list).forEach((btn) => {
    btn.addEventListener('click', async (e) => {
      e.stopPropagation();
      try {
        await api(`/api/sessions/${encodeURIComponent(btn.dataset.del)}`, { method: 'DELETE' });
        if (state.activeSession?.id === btn.dataset.del) newSession();
        state.sessions = await api('/api/sessions');
        renderSessions();
        toast('会话已删除');
      } catch (err) { toast(err.message, true); }
    });
  });
}

function renderMessages() {
  const box = $('#messages');
  const msgs = state.activeSession?.messages ?? [];
  if (!msgs.length) {
    box.innerHTML = `
      <div class="welcome">
        <div class="welcome-ico">◈</div>
        <h2>一句话调度本机 Agent 与模型</h2>
        <p>默认以本机 Ollama 模型为主；需要代码、文件、工具执行时自动路由到最合适的本地 Agent。云模型作为可配置兜底。</p>
        <div class="example-chips">
          <button class="chip" data-prompt="用简单的语言解释一下本地模型路由和云端降级的区别">解释本地模型路由</button>
          <button class="chip" data-prompt="扫描本机所有 agent 并列出健康状态">扫描本机 Agent</button>
          <button class="chip" data-prompt="查看当前调度器压力和最近告警">查看调度压力</button>
        </div>
      </div>`;
    bindChips();
    return;
  }
  box.innerHTML = msgs.map((m) => {
    const isLocalModel = m.modelId && state.models?.models?.find((x) => x.id === m.modelId)?.local;
    const tags = [];
    if (m.modelId) tags.push(badge(`模型 ${m.modelId}`, isLocalModel ? 'teal' : 'warn'));
    if (m.agentId) tags.push(badge(`执行器 ${m.agentId}`, 'indigo'));
    if (m.mode === 'agent-dispatch') tags.push(badge('Agent 分发'));
    else if (m.mode === 'model-inference') tags.push(badge('模型直连'));
    if (m.durationMs != null) tags.push(badge(`${m.durationMs}ms`));
    if (m.runId) tags.push(badge(`run ${shortId(m.runId, 12)}`));
    if (m.approvalId) tags.push(badge(`审批 ${shortId(m.approvalId, 12)}`, 'warn'));
    if (m.error) tags.push(badge('失败', 'crit'));
    return `<div class="msg ${esc(m.role)} ${m.error ? 'error' : ''}">
      <div class="msg-meta">${esc(m.role === 'user' ? '你' : 'agentctl')} · ${esc(fmtTime(m.createdAt))}</div>
      <div class="msg-bubble">${esc(m.content)}</div>
      ${m.role === 'assistant' && tags.length ? `<div class="msg-meta">${tags.join('')}</div>` : ''}
    </div>`;
  }).join('');
  box.scrollTop = box.scrollHeight;
}

function bindChips() {
  $$('#messages .chip').forEach((c) => c.addEventListener('click', () => {
    $('#prompt-input').value = c.dataset.prompt;
    $('#prompt-input').focus();
  }));
}

function newSession() {
  state.activeSession = null;
  renderMessages();
  renderSessions();
  renderContext();
  $('#prompt-input').focus();
}

async function loadSession(id) {
  try {
    state.activeSession = await api(`/api/sessions/${encodeURIComponent(id)}`);
    $('#global-policy').value = state.activeSession.policy || 'local-first';
    state.policy = $('#global-policy').value;
    if (state.activeSession.preferredModelId) $('#sel-model').value = state.activeSession.preferredModelId;
    if (state.activeSession.preferredAgentId) $('#sel-agent').value = state.activeSession.preferredAgentId;
    $('#sel-mode').value = state.activeSession.mode || 'auto';
    updateComposerHint();
    renderMessages();
    renderSessions();
  } catch (err) { toast(err.message, true); }
}

async function send() {
  if (state.busy) return;
  const input = $('#prompt-input');
  const prompt = input.value.trim();
  if (!prompt) return;
  const side = $('#sel-side-effects').value;
  if (side !== 'none' && !confirm(`此任务声明副作用为 ${side}，确认执行？`)) return;

  state.busy = true;
  $('#btn-send').disabled = true;
  $('#btn-send').textContent = '执行中…';
  input.value = '';
  if (!state.activeSession) {
    state.activeSession = {
      id: 'pending',
      title: prompt.slice(0, 42),
      messages: [],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      policy: state.policy,
      mode: $('#sel-mode').value,
    };
  }
  state.activeSession.messages.push({
    id: 'pending-user', role: 'user', content: prompt, createdAt: new Date().toISOString(),
  });
  renderMessages();

  try {
    const body = {
      prompt,
      ...(state.activeSession.id !== 'pending' ? { sessionId: state.activeSession.id } : {}),
      mode: $('#sel-mode').value,
      policy: state.policy,
      sideEffects: side,
      ...($('#sel-model').value ? { modelId: $('#sel-model').value } : {}),
      ...($('#sel-agent').value ? { agentId: $('#sel-agent').value } : {}),
    };
    const result = await api('/api/chat', { method: 'POST', body: JSON.stringify(body) });
    state.activeSession = result.session;
    state.lastDecision = {
      modelDecision: result.modelDecision,
      agentDecision: result.agentDecision,
      executionMode: result.executionMode,
      fallbackUsed: result.fallbackUsed,
    };
    renderContext();
    await refreshAll();
    renderMessages();
    if (result.awaitingApproval) {
      toast(`已创建审批请求 ${result.approval.id}，请在「审批与决策校准」中处理`);
    }
  } catch (err) {
    state.activeSession.messages.push({
      id: 'pending-err', role: 'assistant', content: `执行失败：${err.message}`,
      createdAt: new Date().toISOString(), error: err.message,
    });
    renderMessages();
    toast(err.message, true);
  } finally {
    state.busy = false;
    $('#btn-send').disabled = false;
    $('#btn-send').textContent = '发送 ↵';
    input.focus();
  }
}

function renderContext() {
  const models = state.models?.models ?? [];
  const local = models.filter((m) => m.local);
  const cloud = models.filter((m) => !m.local);
  const selected = state.models?.decision?.selected;
  $('#ctx-models').innerHTML = `
    <div class="kv"><span class="k">本机模型</span><span class="v">${local.length}</span></div>
    <div class="kv"><span class="k">云模型</span><span class="v">${cloud.length}</span></div>
    <div class="kv"><span class="k">默认选中</span><span class="v">${esc(selected?.name || '无可用模型')}</span></div>
    <div class="kv"><span class="k">策略</span><span class="v">${esc(state.policy)}</span></div>
    ${state.models?.decision?.fallbackUsed ? '<div style="margin-top:6px">' + badge('已降级云模型', 'warn') + '</div>' : ''}
    ${local.length ? `<div style="margin-top:8px">${local.slice(0, 4).map((m) => badge(`${m.name}${m.loaded ? ' · 已加载' : ''}`, 'teal')).join('')}</div>` : '<div class="empty small">本机 Ollama 暂无模型，可配置云模型兜底</div>'}
  `;

  const d = state.lastDecision;
  if (!d) {
    $('#ctx-decision').innerHTML = '<div class="empty small">发送任务后显示模型与 Agent 打分</div>';
  } else {
    const md = d.modelDecision;
    const ad = d.agentDecision;
    const top = (md?.ranked ?? []).filter((r) => !r.excluded).slice(0, 3);
    $('#ctx-decision').innerHTML = `
      <div class="kv"><span class="k">执行路径</span><span class="v">${esc(d.executionMode)}</span></div>
      <div class="kv"><span class="k">选中模型</span><span class="v">${esc(md?.selected?.id || '-')}</span></div>
      <div class="kv"><span class="k">选中 Agent</span><span class="v">${esc(ad?.selectedAgentId || '-')}</span></div>
      <div class="kv"><span class="k">模型依据</span><span class="v">${esc(md?.reason || '-')}</span></div>
      ${top.length ? `<div style="margin-top:8px">${top.map((r) => badge(`${r.model.name} ${r.score}`, r.model.local ? 'teal' : 'warn')).join('')}</div>` : ''}
    `;
  }

  const m = state.metrics;
  if (m) {
    const lc = m.local?.avgTps ?? 0;
    const cc = m.cloud?.avgTps ?? 0;
    $('#ctx-compare').innerHTML = `
      <div class="kv"><span class="k">本地样本 / 均速</span><span class="v" style="color:var(--teal)">${m.localCount} · ${lc} tok/s</span></div>
      <div class="kv"><span class="k">云样本 / 均速</span><span class="v" style="color:var(--warn)">${m.cloudCount} · ${cc} tok/s</span></div>
      <div class="kv"><span class="k">fallbackUsed</span><span class="v" style="color:${m.fallbackRate > 0 ? 'var(--warn)' : 'var(--ok)'}">${m.fallbackCount} / ${m.total} (${m.fallbackRate}%)</span></div>
      ${m.speedupRatio !== null ? `<div class="kv"><span class="k">本地 / 云吞吐比</span><span class="v">${m.speedupRatio}×</span></div>` : ''}
    `;
  }

  const pendingApr = (state.approvals ?? []).filter((a) => a.status === 'pending').length;
  const cal = state.calibration?.config;
  $('#ctx-governance').innerHTML = `
    <div class="kv"><span class="k">待审批请求</span><span class="v" style="color:${pendingApr ? 'var(--warn)' : 'var(--ok)'}">${pendingApr}</span></div>
    <div class="kv"><span class="k">历史权重校准</span><span class="v" style="color:${cal?.enabled ? 'var(--teal)' : 'var(--muted)'}">${cal?.enabled ? `启用 · ${cal.strength}` : '未启用'}</span></div>
  `;

  const s = state.snapshot?.scheduler;
  if (s) {
    const ratio = Math.round((s.pressureRatio ?? (s.maxConcurrency ? s.activeCount / s.maxConcurrency : 0)) * 100);
    $('#ctx-scheduler').innerHTML = `
      <div class="kv"><span class="k">压力等级</span><span class="v">${esc(s.pressure || 'normal')}</span></div>
      <div class="bar ${s.pressure === 'critical' ? 'crit' : s.pressure === 'warning' ? 'warn' : ''}"><span style="width:${Math.min(100, ratio)}%"></span></div>
      <div class="kv"><span class="k">并发 / 上限</span><span class="v">${s.activeCount} / ${s.maxConcurrency}</span></div>
      <div class="kv"><span class="k">预算使用</span><span class="v">${s.usedMemMb} / ${s.budgetMb} MB</span></div>
      <div class="kv"><span class="k">排队 / 拒绝</span><span class="v">${s.waiters} / ${s.rejections ?? 0}</span></div>
    `;
  }
  const alerts = (state.snapshot?.alerts ?? []).slice(-4).reverse();
  $('#ctx-alerts').innerHTML = alerts.length
    ? alerts.map((a) => `<div class="alert-item">${badge(a.level || 'warning', a.level === 'critical' ? 'crit' : 'warn')} <span class="code">${esc(a.code || a.type || '')}</span><div class="muted">${esc(a.message || '')}</div></div>`).join('')
    : '<div class="empty small">无告警</div>';
}

/* ---- Local vs Cloud comparison view ---- */
async function loadMetrics() {
  try {
    state.metrics = await api(`/api/metrics?policy=${encodeURIComponent(state.policy)}`);
    renderCompare();
    renderContext();
  } catch (err) {
    toast(err.message, true);
  }
}

function fmtTps(v) {
  return typeof v === 'number' ? `${v.toFixed(1)}` : '—';
}

function compareCard(title, kind, stats, count, ratio) {
  const cls = kind === 'local' ? 'teal' : 'warn';
  const accent = kind === 'local' ? 'var(--teal)' : 'var(--warn)';
  return `
    <div class="cmp-card ${kind}">
      <div class="cmp-card-head">
        <div>
          <div class="cmp-card-title">${title}</div>
          <div class="cmp-card-sub">${count} 次真实推理样本</div>
        </div>
        ${badge(kind === 'local' ? '本地命中 · fallbackUsed=false' : '云路径 · 含降级', cls)}
      </div>
      <div class="cmp-tps"><span style="color:${accent}">${fmtTps(stats.avgTps)}</span><small> tok/s 平均吞吐</small></div>
      <div class="cmp-bar"><span style="width:${Math.max(0, Math.min(100, ratio))}%;background:${accent}"></span></div>
      <div class="cmp-metrics">
        <div><span>峰值 tok/s</span><b>${fmtTps(stats.maxTps)}</b></div>
        <div><span>最低 tok/s</span><b>${fmtTps(stats.minTps)}</b></div>
        <div><span>平均延迟</span><b>${stats.avgDurationMs} ms</b></div>
        <div><span>平均输出 token</span><b>${stats.avgTokens}</b></div>
        <div><span>累计输出 token</span><b>${stats.totalTokens}</b></div>
      </div>
    </div>
  `;
}

function renderCompareChart(timeline) {
  if (!timeline.length) return '<div class="empty small">暂无推理样本，点击右上角按钮触发一次本地推理与云降级对照</div>';
  const width = 1000;
  const height = 190;
  const pad = { l: 38, r: 14, t: 18, b: 34 };
  const innerW = width - pad.l - pad.r;
  const innerH = height - pad.t - pad.b;
  const maxTps = Math.max(10, ...timeline.map((s) => s.tokensPerSecond));
  const axisMax = Math.ceil(maxTps / 10) * 10;
  const slot = innerW / timeline.length;
  const barW = Math.max(4, Math.min(26, slot * 0.66));
  const ticks = [0, 0.25, 0.5, 0.75, 1].map((f) => Math.round(axisMax * f * 10) / 10);
  const grid = ticks.map((t) => {
    const y = pad.t + innerH - (t / axisMax) * innerH;
    return `<line x1="${pad.l}" y1="${y.toFixed(1)}" x2="${width - pad.r}" y2="${y.toFixed(1)}" stroke="var(--border-soft)" stroke-width="1"/>
      <text x="${pad.l - 7}" y="${(y + 4).toFixed(1)}" text-anchor="end" fill="var(--muted)" font-size="10" font-family="var(--mono)">${t}</text>`;
  }).join('');
  const bars = timeline.map((s, i) => {
    const x = pad.l + i * slot + (slot - barW) / 2;
    const h = Math.max(2, (s.tokensPerSecond / axisMax) * innerH);
    const y = pad.t + innerH - h;
    const color = s.local ? 'var(--teal)' : 'var(--warn)';
    const tip = `${fmtTime(s.at)} | ${s.policy} | ${s.modelId || '-'} | ${s.tokensPerSecond} tok/s | fallbackUsed=${s.fallbackUsed}`;
    const mark = s.fallbackUsed
      ? `<circle cx="${(x + barW / 2).toFixed(1)}" cy="${(y - 7).toFixed(1)}" r="3.5" fill="none" stroke="var(--crit)" stroke-width="1.6"/>`
      : '';
    const label = i % Math.ceil(timeline.length / 8) === 0
      ? `<text x="${(x + barW / 2).toFixed(1)}" y="${height - 10}" text-anchor="middle" fill="var(--muted)" font-size="10" font-family="var(--mono)">${new Date(s.at).toLocaleTimeString('zh-CN', { hour12: false })}</text>`
      : '';
    return `<g><title>${esc(tip)}</title><rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${barW.toFixed(1)}" height="${h.toFixed(1)}" rx="3" fill="${color}" opacity=".88"/>${mark}${label}</g>`;
  }).join('');
  return `<div class="table-wrap"><svg viewBox="0 0 ${width} ${height}" style="width:100%;min-width:640px;display:block">${grid}${bars}</svg></div>`;
}

function renderCompare() {
  const m = state.metrics;
  if (!m) return;
  const ls = m.local ?? { count: 0, avgTps: 0, maxTps: 0, minTps: 0, avgDurationMs: 0, avgTokens: 0, totalTokens: 0 };
  const cs = m.cloud ?? { count: 0, avgTps: 0, maxTps: 0, minTps: 0, avgDurationMs: 0, avgTokens: 0, totalTokens: 0 };
  const maxAvg = Math.max(1, ls.avgTps, cs.avgTps);
  $('#cmp-stats').innerHTML = `
    <div class="stat"><div class="n">${m.total}</div><div class="l">推理样本总数</div></div>
    <div class="stat"><div class="n" style="color:var(--teal)">${m.localCount}</div><div class="l">本地推理次数</div></div>
    <div class="stat"><div class="n" style="color:var(--warn)">${m.cloudCount}</div><div class="l">云模型次数</div></div>
    <div class="stat"><div class="n" style="color:${m.fallbackRate ? 'var(--warn)' : 'var(--ok)'}">${m.fallbackRate}%</div><div class="l">fallbackUsed 占比 (${m.fallbackCount})</div></div>
    <div class="stat"><div class="n">${m.speedupRatio !== null ? m.speedupRatio + '×' : '—'}</div><div class="l">本地 / 云平均吞吐比</div></div>
  `;
  const d = m.decision;
  $('#cmp-live').innerHTML = `
    <div class="kv"><span class="k">当前策略</span><span class="v">${esc(m.policy)}</span></div>
    <div class="kv"><span class="k">实时路由选中</span><span class="v">${esc(d?.selected?.id || '无可用模型')}</span></div>
    <div class="kv"><span class="k">当前 fallbackUsed</span><span class="v" style="color:${d?.fallbackUsed ? 'var(--warn)' : 'var(--teal)'}">${d?.fallbackUsed ? 'true · 云降级' : 'false · 本地命中'}</span></div>
    <div class="kv"><span class="k">路由依据</span><span class="v">${esc(d?.reason || '-')}</span></div>
  `;
  $('#cmp-cards').innerHTML =
    compareCard('本地推理', 'local', ls, m.localCount, (ls.avgTps / maxAvg) * 100) +
    compareCard('云模型 / 降级', 'cloud', cs, m.cloudCount, (cs.avgTps / maxAvg) * 100);
  $('#cmp-chart').innerHTML = renderCompareChart(m.timeline ?? []);
  const strip = (m.timeline ?? []).map((s) => {
    const color = s.local ? 'var(--teal)' : s.fallbackUsed ? 'var(--warn)' : 'var(--indigo)';
    const border = s.fallbackUsed ? 'var(--crit)' : 'transparent';
    const tip = `${fmtTime(s.at)} | ${s.modelId || '-'} | ${s.tokensPerSecond} tok/s | fallbackUsed=${s.fallbackUsed}`;
    return `<span class="cmp-slot" title="${esc(tip)}" style="background:${color};border-color:${border}"></span>`;
  }).join('');
  $('#cmp-strip').innerHTML = strip || '<div class="empty small">暂无数据</div>';
  $('#cmp-table').innerHTML = (m.recent ?? []).length
    ? m.recent.map((s) => `
      <tr>
        <td class="code">${fmtTime(s.at)}</td>
        <td>${badge(s.policy, s.local ? 'teal' : 'warn')}</td>
        <td class="code">${esc(s.modelId || '-')}</td>
        <td>${s.local ? badge('本地推理', 'teal') : badge(s.fallbackUsed ? '云降级' : '云模型', 'warn')}</td>
        <td class="mono" style="color:${s.fallbackUsed ? 'var(--warn)' : 'var(--ok)'}">${s.fallbackUsed ? 'true' : 'false'}</td>
        <td class="code">${s.completionTokens}${s.tokensEstimated ? ' ~' : ''}</td>
        <td class="code" style="color:${s.local ? 'var(--teal)' : 'var(--warn)'}">${fmtTps(s.tokensPerSecond)}</td>
        <td class="code">${s.durationMs} ms</td>
      </tr>
    `).join('')
    : '<tr><td colspan="8"><div class="empty small">暂无样本</div></td></tr>';
}

async function runBench(policy) {
  if (state.compareBusy) return;
  state.compareBusy = true;
  const btn = policy === 'local-only' ? $('#btn-bench-local') : $('#btn-bench-cloud');
  const prev = btn.textContent;
  btn.disabled = true;
  btn.textContent = '推理中…';
  try {
    const result = await api('/api/chat', {
      method: 'POST',
      body: JSON.stringify({
        prompt: '用一句话解释「本地优先模型路由」的价值。',
        mode: 'auto',
        policy,
        sideEffects: 'none',
      }),
    });
    const msg = result.message || {};
    toast(`${policy} → ${msg.modelId || '-'} · ${fmtTps(msg.tokensPerSecond)} tok/s · fallbackUsed=${result.fallbackUsed}`);
    await loadMetrics();
    await refreshAll();
  } catch (err) {
    toast(`${policy} 对照失败：${err.message}`, true);
  } finally {
    state.compareBusy = false;
    btn.disabled = false;
    btn.textContent = prev;
  }
}

/* ---- Approval queue & historical calibration ---- */
const APR_STATUS = {
  pending: ['待审批', 'warn'],
  approved: ['已批准', 'ok'],
  rejected: ['已拒绝', 'crit'],
  expired: ['已过期', ''],
  consumed: ['已执行', 'teal'],
};
const RISK_KIND = { low: 'ok', medium: 'warn', high: 'crit' };
const TREND_TEXT = { improving: '↑ 改善', stable: '→ 稳定', degrading: '↓ 下滑' };

async function loadGovernance() {
  try {
    const [approvals, calibration] = await Promise.all([
      api('/api/approvals'),
      api('/api/calibration'),
    ]);
    state.approvals = approvals;
    state.calibration = calibration;
    renderGovernance();
  } catch (err) {
    toast(err.message, true);
  }
}

function renderGovernance() {
  const approvals = state.approvals ?? [];
  const c = state.calibration;
  const pending = approvals.filter((a) => a.status === 'pending');
  $('#apr-stats').innerHTML = `
    <div class="stat"><div class="n" style="color:var(--warn)">${pending.length}</div><div class="l">待审批</div></div>
    <div class="stat"><div class="n" style="color:var(--ok)">${approvals.filter((a) => a.status === 'approved' || a.status === 'consumed').length}</div><div class="l">已批准 / 已执行</div></div>
    <div class="stat"><div class="n" style="color:var(--crit)">${approvals.filter((a) => a.status === 'rejected').length}</div><div class="l">已拒绝</div></div>
    <div class="stat"><div class="n">${approvals.length}</div><div class="l">审批请求总数</div></div>
  `;
  $('#apr-table').innerHTML = approvals.length
    ? approvals.map((a) => {
        const [label, kind] = APR_STATUS[a.status] || [a.status, ''];
        const actions = a.status === 'pending'
          ? `<button class="btn teal tiny" data-apr="${esc(a.id)}" data-act="approve">批准</button>
             <button class="btn danger tiny" data-apr="${esc(a.id)}" data-act="reject">拒绝</button>
             <button class="btn ghost tiny" data-apr="${esc(a.id)}" data-act="run">执行</button>`
          : a.status === 'approved'
            ? `<button class="btn teal tiny" data-apr="${esc(a.id)}" data-act="run">执行</button>`
            : '<span class="muted">—</span>';
        return `<tr>
          <td class="code">${esc(shortId(a.id, 18))}</td>
          <td>${badge(label, kind)}</td>
          <td>${badge(a.risk, RISK_KIND[a.risk] || '')}</td>
          <td class="code">${esc(a.sideEffects)}</td>
          <td class="code">${fmtTime(a.createdAt)}<br><span class="muted">${fmtTime(a.expiresAt)}</span></td>
          <td>${esc(a.promptPreview)}<div class="muted">${esc(a.modelId || '-')} · ${esc(a.executionMode)}</div></td>
          <td>${actions}</td>
        </tr>`;
      }).join('')
    : '<tr><td colspan="7"><div class="empty small">暂无审批请求；在任务工作台选择副作用级别后发送即可入队</div></td></tr>';

  if (!c) return;
  const cfg = c.config;
  $('#cal-enabled').checked = !!cfg.enabled;
  $('#cal-strength').value = String(cfg.strength);
  $('#cal-min-samples').value = String(cfg.minSamples);
  $('#cal-stats').innerHTML = `
    <div class="stat"><div class="n" style="color:${cfg.enabled ? 'var(--teal)' : 'var(--muted)'}">${cfg.enabled ? 'ON' : 'OFF'}</div><div class="l">校准状态</div></div>
    <div class="stat"><div class="n">${c.summary.totalRuns}</div><div class="l">历史运行</div></div>
    <div class="stat"><div class="n">${c.summary.totalSamples}</div><div class="l">推理样本</div></div>
    <div class="stat"><div class="n">${c.summary.calibratedAgents} / ${c.summary.calibratedModels}</div><div class="l">已校准 Agent / 模型</div></div>
  `;
  $('#cal-agents').innerHTML = (c.agents ?? []).length
    ? c.agents.map((a) => `<tr>
        <td class="code">${esc(a.agentId)}</td>
        <td class="code">${a.runs}</td>
        <td class="code">${Math.round(a.reliability * 100)}%</td>
        <td class="code">${a.avgDurationMs} ms</td>
        <td class="code">${a.p90DurationMs} ms</td>
        <td>${esc(TREND_TEXT[a.trend] || a.trend)}</td>
        <td class="code" style="color:${a.suggestedDelta > 0 ? 'var(--teal)' : a.suggestedDelta < 0 ? 'var(--crit)' : 'var(--muted)'}">${a.suggestedDelta > 0 ? '+' : ''}${a.suggestedDelta}</td>
      </tr>`).join('')
    : '<tr><td colspan="7"><div class="empty small">暂无运行历史</div></td></tr>';
  $('#cal-models').innerHTML = (c.models ?? []).length
    ? c.models.map((m) => `<tr>
        <td class="code">${esc(m.modelId)}</td>
        <td class="code">${m.samples}</td>
        <td class="code" style="color:${m.local ? 'var(--teal)' : 'var(--warn)'}">${m.avgTps}</td>
        <td class="code">${Math.round(m.errorRate * 100)}%</td>
        <td class="code">${m.avgDurationMs} ms</td>
        <td class="code" style="color:${m.suggestedDelta > 0 ? 'var(--teal)' : m.suggestedDelta < 0 ? 'var(--crit)' : 'var(--muted)'}">${m.suggestedDelta > 0 ? '+' : ''}${m.suggestedDelta}</td>
      </tr>`).join('')
    : '<tr><td colspan="6"><div class="empty small">暂无推理样本</div></td></tr>';
}

async function approvalAction(id, action) {
  try {
    if (action === 'approve' || action === 'reject') {
      const record = await api(`/api/approvals/${encodeURIComponent(id)}/${action}`, {
        method: 'POST',
        body: JSON.stringify({ decidedBy: 'workbench-operator' }),
      });
      toast(`${action === 'approve' ? '已批准' : '已拒绝'} ${record.id}`);
    } else {
      const approval = (state.approvals ?? []).find((a) => a.id === id);
      if (!approval) throw new Error('approval not found in local state');
      const result = await api('/api/chat', {
        method: 'POST',
        body: JSON.stringify({ prompt: approval.request.prompt, approvalId: id }),
      });
      toast(`已按审批 ${id} 执行：${result.message.modelId || result.message.agentId || '-'}`);
    }
    await loadGovernance();
    await refreshAll();
  } catch (err) {
    toast(err.message, true);
  }
}

async function saveCalibration() {
  try {
    const res = await api('/api/calibration', {
      method: 'POST',
      body: JSON.stringify({
        enabled: $('#cal-enabled').checked,
        strength: Number($('#cal-strength').value),
        minSamples: Number($('#cal-min-samples').value),
      }),
    });
    state.calibration = res.report;
    renderGovernance();
    toast(`校准已${res.config.enabled ? '启用' : '关闭'}（强度 ${res.config.strength}）`);
  } catch (err) {
    toast(err.message, true);
  }
}

/* ---- Agents view ---- */
function renderAgents() {
  const agents = state.snapshot?.agents ?? [];
  const filter = ($('#agent-filter').value || '').toLowerCase();
  const list = agents.filter((a) => !filter || `${a.id} ${a.displayName} ${a.capabilities?.join(' ')}`.toLowerCase().includes(filter));
  const online = agents.filter((a) => a.health === 'online').length;
  $('#agent-stats').innerHTML = `
    <div class="stat"><div class="n">${agents.length}</div><div class="l">已发现 Agent</div></div>
    <div class="stat"><div class="n">${online}</div><div class="l">在线</div></div>
    <div class="stat"><div class="n">${agents.filter((a) => a.adapter === 'mcp').length}</div><div class="l">MCP Server</div></div>
    <div class="stat"><div class="n">${agents.filter((a) => a.costTier === 'local').length}</div><div class="l">本地成本档</div></div>
  `;
  $('#agent-table').innerHTML = list.map((a) => `
    <tr>
      <td class="code">${esc(a.id)}<div class="muted" style="font-size:11px">${esc(a.displayName || '')}</div></td>
      <td>${badge(a.adapter, a.adapter === 'mcp' ? 'indigo' : '')}</td>
      <td>${badge(a.health, a.health === 'online' ? 'ok' : a.health === 'offline' ? 'crit' : 'warn')}</td>
      <td>${(a.capabilities || []).map((c) => badge(c)).join('')}</td>
      <td class="mono">${a.memEstimateMb}MB</td>
      <td class="mono">${a.maxConcurrency}</td>
      <td class="code muted">${esc(a.endpoint)}</td>
      <td><button class="btn ghost tiny" data-pick-agent="${esc(a.id)}">选用</button></td>
    </tr>
  `).join('') || '<tr><td colspan="8"><div class="empty">无匹配 Agent</div></td></tr>';
  $$('[data-pick-agent]').forEach((b) => b.addEventListener('click', () => {
    $('#sel-agent').value = b.dataset.pickAgent;
    updateComposerHint();
    setView('workspace');
    toast(`已选用执行器 ${b.dataset.pickAgent}`);
  }));
}

async function simulateRoute() {
  try {
    const caps = $('#route-capability').value ? [$('#route-capability').value] : [];
    const d = await api('/api/route', {
      method: 'POST',
      body: JSON.stringify({
        title: $('#route-prompt').value || 'UI dry-run route',
        capability: caps[0],
        capabilities: caps,
      }),
    });
    const ranked = (d.ranked || []).slice(0, 8);
    $('#route-result').innerHTML = `
      <div class="detail-kv">
        <div class="k">选中 Agent</div><div class="v">${esc(d.selectedAgentId || '-')}</div>
        <div class="k">候选 / 排除</div><div class="v">${ranked.length} / ${(d.ranked || []).filter((r) => r.excluded).length}</div>
      </div>
      <div class="table-wrap"><table><thead><tr><th>#</th><th>Agent</th><th>总分</th><th>依据</th></tr></thead><tbody>
        ${ranked.map((r, i) => `<tr>
          <td class="mono">${i + 1}</td>
          <td class="code">${esc(r.agent?.id || '')}</td>
          <td class="mono">${typeof r.score?.total === 'number' ? r.score.total.toFixed(1) : '-'}</td>
          <td>${(r.reasons || []).map((x) => badge(x)).join('')}${r.excludeReason ? badge(r.excludeReason, 'crit') : ''}</td>
        </tr>`).join('') || '<tr><td colspan="4"><div class="empty">无候选</div></td></tr>'}
      </tbody></table></div>`;
  } catch (err) { toast(err.message, true); }
}

/* ---- Models view ---- */
function renderModels() {
  const models = state.models?.models ?? [];
  const providers = state.models?.providers ?? [];
  const local = models.filter((m) => m.local);
  const cloud = models.filter((m) => !m.local);
  $('#model-stats').innerHTML = `
    <div class="stat"><div class="n">${local.length}</div><div class="l">本机模型</div></div>
    <div class="stat"><div class="n">${cloud.length}</div><div class="l">云模型</div></div>
    <div class="stat"><div class="n">${providers.filter((p) => p.health === 'online').length}/${providers.length}</div><div class="l">在线 Provider</div></div>
    <div class="stat"><div class="n">${esc(state.policy)}</div><div class="l">调度策略</div></div>
  `;
  $('#model-table').innerHTML = models.map((m) => `
    <tr>
      <td class="code">${esc(m.id)}</td>
      <td>${badge(m.local ? '本地' : '云端', m.local ? 'teal' : 'warn')} ${badge(m.providerName)}</td>
      <td>${badge(m.health, m.health === 'online' ? 'ok' : 'crit')}</td>
      <td>${m.loaded ? badge('已加载', 'ok') : '<span class="muted">-</span>'}</td>
      <td class="mono">${fmtSize(m.sizeMb)}</td>
      <td>${m.capabilities.map((c) => badge(c)).join('')}</td>
      <td class="mono">${m.priority}</td>
    </tr>`).join('') || '<tr><td colspan="7"><div class="empty">暂无可用模型。本机 Ollama 在线但无模型权重；可在下方配置云模型 Provider，或 pull 本地模型。</div></td></tr>';

  $('#provider-table').innerHTML = providers.map((p) => `
    <tr>
      <td class="code">${esc(p.id)}<div class="muted" style="font-size:11px">${esc(p.displayName)}</div></td>
      <td>${badge(p.kind)}</td>
      <td>${badge(p.local ? '本地' : '云端', p.local ? 'teal' : 'indigo')}</td>
      <td class="code muted">${esc(p.baseUrl)}</td>
      <td>${badge(p.enabled ? p.health : 'disabled', p.health === 'online' && p.enabled ? 'ok' : 'warn')}</td>
      <td class="mono">${p.modelCount}</td>
      <td>${p.hasApiKey ? badge('已配置', 'ok') : '<span class="muted">-</span>'}</td>
      <td>${p.id !== 'ollama' && p.id !== 'llamacpp' ? `<button class="btn ghost tiny danger" data-del-provider="${esc(p.id)}">删除</button>` : ''}</td>
    </tr>`).join('');
  $$('[data-del-provider]').forEach((b) => b.addEventListener('click', async () => {
    try {
      state.providers = await api(`/api/providers/${encodeURIComponent(b.dataset.delProvider)}`, { method: 'DELETE' });
      await refreshAll();
      toast('Provider 已删除');
    } catch (err) { toast(err.message, true); }
  }));
}

async function submitProvider(e) {
  e.preventDefault();
  const f = e.target;
  const data = Object.fromEntries(new FormData(f).entries());
  data.models = (data.models || '').split(',').map((s) => s.trim()).filter(Boolean);
  data.priority = Number(data.priority || 60);
  if (!data.apiKey) delete data.apiKey;
  try {
    state.providers = await api('/api/providers', { method: 'POST', body: JSON.stringify(data) });
    f.reset();
    await refreshAll();
    toast(`Provider ${data.id} 已保存`);
  } catch (err) { toast(err.message, true); }
}

/* ---- Ops view ---- */
function renderOps() {
  const s = state.snapshot;
  if (!s) return;
  const sch = s.scheduler;
  $('#ops-scheduler').innerHTML = `
    <div class="stat-strip">
      <div class="stat"><div class="n">${esc(sch.pressure || 'normal')}</div><div class="l">压力等级</div></div>
      <div class="stat"><div class="n">${sch.activeCount}/${sch.maxConcurrency}</div><div class="l">并发 / 上限</div></div>
      <div class="stat"><div class="n">${sch.waiters}</div><div class="l">等待队列</div></div>
      <div class="stat"><div class="n">${sch.peakActiveCount}</div><div class="l">峰值并发</div></div>
      <div class="stat"><div class="n">${sch.usedMemMb}/${sch.budgetMb}</div><div class="l">预算 MB</div></div>
      <div class="stat"><div class="n">${sch.rejections ?? 0}/${sch.timeouts ?? 0}</div><div class="l">拒绝 / 超时</div></div>
    </div>
    <pre class="json-view">${esc(JSON.stringify(sch, null, 2))}</pre>`;

  const alerts = (s.alerts || []).slice(-20).reverse();
  $('#ops-alerts').innerHTML = alerts.length
    ? alerts.map((a) => `<div class="alert-item">
        ${badge(a.level || 'warning', a.level === 'critical' ? 'crit' : 'warn')}
        <span class="code">${esc(a.code || a.type || '')}</span>
        <span class="muted">${esc(fmtTime(a.at || a.createdAt))}</span>
        <div>${esc(a.message || '')}</div></div>`).join('')
    : '<div class="empty small">暂无告警</div>';

  const runs = (s.runs || []).slice(0, 20);
  $('#ops-runs').innerHTML = runs.length
    ? `<div class="table-wrap"><table><thead><tr><th>Run</th><th>Agent</th><th>退出码</th><th>耗时</th><th></th></tr></thead><tbody>
        ${runs.map((r) => `<tr class="clickable" data-run="${esc(r.id)}">
          <td class="code">${esc(shortId(r.id, 16))}</td>
          <td class="code">${esc(r.agentId)}</td>
          <td class="mono">${badge(r.exitCode === 0 ? 'ok' : 'crit', r.exitCode === 0 ? 'ok' : 'crit')}${esc(r.exitCode ?? '-')}</td>
          <td class="mono">${r.durationMs ?? '-'}ms</td>
          <td><button class="btn ghost tiny" data-run-log="${esc(r.id)}">日志</button></td>
        </tr>`).join('')}</tbody></table></div>`
    : '<div class="empty small">暂无运行记录</div>';
  $$('[data-run-log], [data-run]').forEach((el) => el.addEventListener('click', async () => {
    const runId = el.dataset.runLog || el.dataset.run;
    try {
      const text = await api(`/api/logs?runId=${encodeURIComponent(runId)}&stream=stdout`);
      $('#log-title').textContent = `run ${runId}`;
      $('#ops-log').textContent = text || '(空输出)';
    } catch (err) { toast(err.message, true); }
  }));

  const renderSummaryList = (items, target, endpoint) => {
    if (!items?.length) { $(target).innerHTML = '<div class="empty small">暂无记录</div>'; return; }
    $(target).innerHTML = items.slice(0, 12).map((it) => `
      <div class="list-item clickable" data-open="${endpoint}/${encodeURIComponent(it.id)}">
        <span class="code">${esc(shortId(it.id, 18))}</span>
        <span class="muted">${esc(fmtTime(it.generatedAt || it.createdAt || it.startedAt))}</span>
        ${it.mode ? badge(it.mode, 'indigo') : ''}
        ${it.passed === false || it.status === 'failed' ? badge('failed', 'crit') : ''}
      </div>`).join('');
    $$(`${target} [data-open]`).forEach((el) => el.addEventListener('click', async () => {
      try {
        const data = await api(el.dataset.open);
        $('#json-view')?.remove();
        const pre = document.createElement('pre');
        pre.id = 'json-view'; pre.className = 'json-view'; pre.textContent = JSON.stringify(data, null, 2);
        el.parentElement.appendChild(pre);
      } catch (err) { toast(err.message, true); }
    }));
  };
  renderSummaryList(s.plans, '#ops-plans', '/api/plans');
  renderSummaryList(s.batches, '#ops-batches', '/api/batches');
  renderSummaryList(s.stressReports, '#ops-reports', '/api/stress-reports');
}

async function runStress() {
  try {
    const body = {
      tasks: Number($('#st-tasks').value),
      concurrency: Number($('#st-concurrency').value),
      budgetMb: Number($('#st-budget').value),
      waitTimeoutMs: Number($('#st-wait').value),
      holdMs: Number($('#st-hold').value),
    };
    const out = await api('/api/stress', { method: 'POST', body: JSON.stringify(body) });
    const r = out.report;
    $('#stress-result').innerHTML = `
      <div class="stat-strip">
        <div class="stat"><div class="n">${r.succeeded}/${r.total}</div><div class="l">成功 / 总数</div></div>
        <div class="stat"><div class="n">${r.timedOut}</div><div class="l">等待超时</div></div>
        <div class="stat"><div class="n">${r.peakActive}</div><div class="l">峰值并发</div></div>
        <div class="stat"><div class="n">${r.peakQueue}</div><div class="l">峰值队列</div></div>
        <div class="stat"><div class="n">${r.alerts?.total ?? 0}</div><div class="l">告警数</div></div>
      </div>
      <pre class="json-view">${esc(JSON.stringify(r, null, 2))}</pre>`;
    await refreshAll();
    toast('压测完成，报告已保存');
  } catch (err) { toast(err.message, true); }
}

function bindGlobal() {
  $$('.nav-item').forEach((b) => b.addEventListener('click', () => setView(b.dataset.view)));
  $('#btn-new-session').addEventListener('click', newSession);
  $('#global-policy').addEventListener('change', async (e) => {
    state.policy = e.target.value;
    updateComposerHint();
    try {
      state.models = await api(`/api/models?policy=${encodeURIComponent(state.policy)}`);
      renderSelectors();
      renderContext();
      if (state.view === 'models') renderModels();
    } catch (err) { toast(err.message, true); }
  });
  ['#sel-model', '#sel-agent', '#sel-mode', '#sel-side-effects'].forEach((s) =>
    $(s).addEventListener('change', updateComposerHint));
  $('#btn-send').addEventListener('click', send);
  $('#prompt-input').addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send(); }
  });
  bindChips();
  $('#btn-toggle-ctx').addEventListener('click', () => {
    state.contextOpen = !state.contextOpen;
    $('.workspace-grid').classList.toggle('no-context', !state.contextOpen);
    $('#context-panel').style.display = state.contextOpen ? '' : 'none';
    $('#btn-toggle-ctx').textContent = state.contextOpen ? '收起' : '展开';
  });
  $('#btn-rescan').addEventListener('click', async () => {
    try {
      await api('/api/scan', { method: 'POST', body: '{}' });
      await refreshAll();
      toast('扫描完成');
    } catch (err) { toast(err.message, true); }
  });
  $('#btn-refresh-agents').addEventListener('click', () => refreshAll());
  $('#agent-filter').addEventListener('input', renderAgents);
  $('#btn-route').addEventListener('click', simulateRoute);
  $('#btn-refresh-models').addEventListener('click', async () => {
    try {
      state.models = await api(`/api/models?policy=${encodeURIComponent(state.policy)}&refresh=1`);
      state.providers = await api('/api/providers');
      renderSelectors(); renderContext(); renderModels();
      toast('模型探测完成');
    } catch (err) { toast(err.message, true); }
  });
  $('#provider-form').addEventListener('submit', submitProvider);
  $('#btn-open-compare').addEventListener('click', () => setView('compare'));
  $('#btn-open-governance').addEventListener('click', () => setView('governance'));
  $('#btn-bench-local').addEventListener('click', () => runBench('local-only'));
  $('#btn-bench-cloud').addEventListener('click', () => runBench('cloud-only'));
  $('#btn-refresh-metrics').addEventListener('click', loadMetrics);
  $('#btn-refresh-approvals').addEventListener('click', loadGovernance);
  $('#btn-save-calibration').addEventListener('click', saveCalibration);
  $('#apr-table').addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-apr]');
    if (btn) approvalAction(btn.dataset.apr, btn.dataset.act);
  });
  $('#btn-stress').addEventListener('click', runStress);
  $('#btn-clear-alerts').addEventListener('click', async () => {
    try {
      await api('/api/alerts/clear', { method: 'POST', body: '{}' }).catch(() => null);
      await refreshAll();
      toast('已刷新告警');
    } catch (err) { toast(err.message, true); }
  });
}

async function init() {
  bindGlobal();
  try {
    await refreshAll();
    renderMessages();
    const initialView = new URLSearchParams(location.search).get('view');
    if (initialView && $('#view-' + initialView)) setView(initialView);
  } catch (err) {
    toast(`初始化失败：${err.message}`, true);
  }
  setInterval(() => {
    if (state.busy) return;
    if (state.view === 'workspace') {
      api('/api/snapshot').then((s) => { state.snapshot = s; renderContext(); renderRailMeta(); }).catch(() => {});
    } else if (state.view === 'compare' && !state.compareBusy) {
      loadMetrics();
    } else if (state.view === 'governance' && !state.compareBusy) {
      loadGovernance();
    }
  }, 15_000);
}

init();
