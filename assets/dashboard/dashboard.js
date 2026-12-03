/* 仪表盘脚本只消费元数据；不会发起网络请求、执行日志内容或直接访问文件。 */
(() => {
  const api = acquireVsCodeApi();
  const saved = api.getState();
  let range = [60, 120, 300].includes(saved?.range) ? saved.range : 60;
  let latest;
  /** 悬停时间在每秒重绘后保留，完成记录校正时可直接看到该秒的新组成。 */
  let hoverTime;
  const namespace = 'http://www.w3.org/2000/svg';
  /** 仅使用纯文本写入用户目录、模型和翻译，避免日志字段成为可执行 HTML。 */
  function text(id, value) { document.getElementById(id).textContent = value; }
  /** 创建具有有限 SVG 属性的图形节点。 */
  function svg(tag, attributes, content) {
    const node = document.createElementNS(namespace, tag);
    for (const [key, value] of Object.entries(attributes)) node.setAttribute(key, String(value));
    if (content !== undefined) node.textContent = content;
    return node;
  }
  /** 按当前手动选择的语言格式化数量，悬停可查看完整计数。 */
  function number(value, compact = false) {
    return new Intl.NumberFormat(latest.locale, { notation: compact ? 'compact' : 'standard', maximumFractionDigits: compact ? 1 : 0 }).format(value);
  }
  /** 微小正金额仍明确显示，未知且没有已计价部分时显示占位符。 */
  function dollars(value, known = true) {
    if (!known) return '—';
    if (value > 0 && value < .0001) return '<$0.0001';
    return new Intl.NumberFormat(latest.locale, { style: 'currency', currency: 'USD', currencyDisplay: 'narrowSymbol', minimumFractionDigits: 2, maximumFractionDigits: value < 1 ? 4 : 2 }).format(value);
  }
  /** 原始日志时间统一由客户端按所选界面语言显示，重置日期保留日期避免跨日误读。 */
  function dateTime(value) { return new Date(value).toLocaleString(latest.locale, { hour12: false }); }
  /** 剩余时间随宿主刷新更新，绝对重置日期始终保留，倒计时不修改厂商百分比。 */
  function until(value) {
    const minutes = Math.max(1, Math.ceil((value - latest.data.now) / 60000));
    const [amount, unit] = minutes >= 2880 ? [Math.ceil(minutes / 1440), 'day'] : minutes >= 60 ? [Math.ceil(minutes / 60), 'hour'] : [minutes, 'minute'];
    return new Intl.RelativeTimeFormat(latest.locale, { numeric: 'always' }).format(amount, unit);
  }
  /** 额度只绘制最新账户快照，到达重置时间后等待新日志，不伪造零用量。 */
  function drawQuota() {
    const { data, labels } = latest, quota = data.quota, snapshot = quota.snapshot;
    const container = document.getElementById('quota-windows'); container.replaceChildren();
    text('quota-plan', snapshot?.plan || ''); document.getElementById('quota-plan').hidden = !snapshot?.plan;
    text('quota-empty', labels.quotaMissing); document.getElementById('quota-empty').hidden = !!snapshot;
    text('quota-age', snapshot ? `${quota.state === 'stale' ? labels.quotaStale : labels.quotaFresh} · ${labels.quotaAge}: ${dateTime(snapshot.observed)}` : '');
    document.getElementById('quota-age').hidden = !snapshot;
    for (const window of snapshot?.windows || []) {
      const expired = window.resetsAt !== undefined && data.now >= window.resetsAt;
      const item = document.createElement('div'); item.className = `quota-window${expired || quota.state === 'stale' ? ' old-snapshot' : ''}`;
      const heading = document.createElement('div'); heading.className = 'quota-window-heading';
      const name = document.createElement('span');
      const minutes = window.minutes;
      name.textContent = window.kind === 'fiveHour' ? labels.quotaFiveHour : window.kind === 'sevenDay' ? labels.quotaSevenDay : minutes % 1440 === 0 ? `${number(minutes / 1440)}d` : minutes % 60 === 0 ? `${number(minutes / 60)}h` : `${number(minutes)}m`;
      const percent = Math.max(0, Math.min(100, window.usedPercent));
      const value = document.createElement('strong'); value.textContent = `${number(Math.round(percent))}% ${labels.quotaUsed}`;
      heading.append(name, value);
      const bar = document.createElement('progress'); bar.max = 100; bar.value = percent;
      bar.setAttribute('aria-label', `${labels.quota} · ${name.textContent}`); bar.setAttribute('aria-valuetext', value.textContent);
      const reset = document.createElement('p'); reset.className = 'small muted quota-reset';
      reset.textContent = expired ? `${labels.quotaExpired} · ${dateTime(window.resetsAt)}` : window.resetsAt === undefined ? labels.quotaUnknownReset : `${labels.quotaReset}: ${dateTime(window.resetsAt)} · ${until(window.resetsAt)}`;
      item.append(heading, bar, reset); container.append(item);
    }
  }
  /** 等待中的数字为已等待时长；活跃已观测和最近调用使用明确的来源标识。 */
  function drawLatency() {
    const { data, labels, context } = latest;
    const latency = context.enabled && !context.error ? data.latency : { state: 'unavailable', requests: 0 };
    const stateLabel = labels[{ waiting: 'latencyWaiting', observed: 'latencyObserved', last: 'latencyLast', unavailable: 'latencyUnavailable' }[latency.state]];
    text('latency-state', stateLabel);
    text('latency-value', latency.ms === undefined ? '—' : `${latency.state === 'waiting' ? '≥' : ''}${new Intl.NumberFormat(latest.locale, { maximumFractionDigits: 1, minimumFractionDigits: 1 }).format(latency.ms / 1000)}`);
    text('latency-detail', latency.state === 'unavailable' ? labels.latencyMissing : latency.state === 'last' ? `${labels.latencyLast} · ${dateTime(latency.at)}` : `${number(latency.requests)} ${latency.state === 'waiting' ? labels.waitingRequests : labels.observedRequests}`);
    document.getElementById('latency-value').dataset.state = latency.state;
  }
  /** 按模型速度与主读数共享三秒窗口，不从会话显示值二次相加或反推模型。 */
  function drawModels() {
    const { data, labels, context } = latest;
    const container = document.getElementById('model-speeds'); container.replaceChildren();
    if (!data.models.length) { const empty = document.createElement('p'); empty.className = 'small muted'; empty.textContent = labels.noModelSpeeds; container.append(empty); }
    for (const model of data.models) {
      const row = document.createElement('div'); row.className = 'model-speed';
      const name = document.createElement('strong'); name.className = 'model-speed-name'; name.textContent = model.model || labels.unknownModel;
      const speed = document.createElement('strong'); speed.className = 'model-speed-rate';
      speed.textContent = !context.enabled || context.error ? '—' : `${model.estimatedRate > 0 ? '~' : ''}${model.rate.toFixed(1)} tok/s`;
      speed.title = `${labels.measured}: ${model.measuredRate.toFixed(1)} · ${labels.estimated}: ${model.estimatedRate.toFixed(1)} · ${labels.estimateShare}: ${number(model.estimatedShare * 100)}%`;
      const activity = document.createElement('span'); activity.className = 'small muted model-speed-activity'; activity.textContent = `${labels.generating}: ${number(model.active)} · ${labels.tools}: ${number(model.tools)} · ${labels.sessions}: ${number(model.sessions)}`;
      row.append(name, speed, activity); container.append(row);
    }
  }
  /** 模型及费用明细只用纯文本 DOM；保留部分估算和未计价的区别。 */
  function drawCosts() {
    const { data, labels } = latest, cost = data.cost;
    const complete = cost.complete === cost.responses;
    text('cost-state', complete ? labels.estimatedTotal : labels.knownSubtotal);
    text('cost-total', dollars(cost.usd, cost.usd > 0 || complete));
    text('cost-coverage', `${labels.pricedResponses}: ${number(cost.complete)} / ${number(cost.responses)}`);
    text('cost-price-date', `${labels.priceSnapshot}: ${cost.priceDate}`);
    text('cost-period', labels[{ '30m': 'last30m', today: 'today', '7d': 'last7d', '30d': 'last30d' }[data.usage.range]]);
    for (const key of ['ordinary', 'cached', 'output']) {
      const part = cost[key]; text(`cost-${key}`, dollars(part.usd, part.pricedTokens > 0 || complete));
      document.getElementById(`cost-${key}`).title = `${number(part.pricedTokens)} / ${number(part.tokens)} tokens`;
    }
    const container = document.getElementById('cost-models'); container.replaceChildren();
    if (!cost.models.length) { const empty = document.createElement('p'); empty.className = 'small muted cost-empty'; empty.textContent = labels.costEmpty; container.append(empty); }
    for (const row of cost.models) {
      const item = document.createElement('div'); item.className = 'cost-model';
      const heading = document.createElement('div'); heading.className = 'cost-model-heading';
      const model = document.createElement('strong'); model.textContent = row.model || labels.unknownModel;
      const amount = document.createElement('strong'); amount.textContent = row.source === 'unknown' ? labels.unpriced : dollars(row.usd, row.usd > 0 || row.complete === row.responses);
      const source = document.createElement('span'); source.className = 'small muted';
      source.textContent = `${row.source === 'custom' ? labels.customPrice : row.source === 'builtin' ? labels.standardPrice : labels.unpriced} · ${number(row.complete)}/${number(row.responses)} ${labels.requestUnit}`;
      if (row.longContextResponses) source.textContent += ` · ${labels.longContextPrice}: ${number(row.longContextResponses)}`;
      heading.append(model, amount); item.append(heading, source);
      const parts = document.createElement('div'); parts.className = 'cost-model-parts';
      for (const [key, label] of [['ordinary', 'ordinaryInput'], ['cached', 'cachedInput'], ['output', 'output']]) {
        const part = row[key], detail = document.createElement('span');
        const name = document.createElement('span'); name.className = 'small muted'; name.textContent = labels[label];
        const value = document.createElement('span'); value.textContent = dollars(part.usd, row.source !== 'unknown' && (part.pricedTokens > 0 || row.complete === row.responses));
        const count = document.createElement('span'); count.className = 'small muted';
        const unknownCount = key !== 'output' && part.tokens === 0 && (row.unknownInput > 0 || row.missingInput > 0);
        count.textContent = `${unknownCount ? '—' : number(part.tokens, true)} tokens`;
        const rate = row.price?.[key === 'ordinary' ? 'input' : key === 'cached' ? 'cachedInput' : 'output'];
        detail.title = `${unknownCount ? labels.incomplete : `${number(part.pricedTokens)} / ${number(part.tokens)} tokens`}${rate !== undefined ? ` · ${rate} ${labels.priceUnit}` : ''}`;
        detail.append(name, value, count); parts.append(detail);
      }
      item.append(parts); container.append(item);
    }
    const warnings = [!complete ? labels.costPartial : '', cost.unknownInput ? `${labels.unknownInput}: ${number(cost.unknownInput)}` : '',
      cost.missingInput ? `${labels.missingInput}: ${number(cost.missingInput)}` : '', cost.missingWrites ? `${labels.missingWrites}: ${number(cost.missingWrites)}` : '', cost.cacheWrites ? `${labels.cacheWrites}: ${number(cost.cacheWrites)}` : ''].filter(Boolean);
    text('cost-warning', warnings.join(' · ')); document.getElementById('cost-warning').hidden = !warnings.length;
  }
  /** 绘制重建后的一秒桶：蓝线是实测部分，蓝绿虚线是含估算的合计。 */
  function drawChart() {
    const { data, labels } = latest;
    const chart = document.getElementById('chart');
    const start = data.now - range * 1000;
    const points = data.points.filter(point => point.time >= start && point.time <= data.now);
    const max = Math.max(10, Math.ceil(Math.max(...points.map(point => point.rate), 0) / 25) * 25);
    const width = Math.max(240, chart.getBoundingClientRect().width);
    chart.setAttribute('viewBox', `0 0 ${width} 190`);
    const left = 33, right = width - 7, top = 18, bottom = 161;
    const x = point => left + (point.time - start) / (range * 1000) * (right - left);
    const y = point => bottom - point.rate / max * (bottom - top);
    chart.replaceChildren();
    chart.setAttribute('aria-label', labels.chartLabel);
    const defs = svg('defs', {}), gradient = svg('linearGradient', { id: 'trend-fill', x1: 0, y1: 0, x2: 0, y2: 1 });
    gradient.append(svg('stop', { offset: 0, 'stop-color': 'var(--accent)', 'stop-opacity': .2 }), svg('stop', { offset: 1, 'stop-color': 'var(--accent)', 'stop-opacity': 0 }));
    defs.append(gradient); chart.append(defs);
    for (let index = 0; index <= 3; index++) {
      const ordinate = top + index * (bottom - top) / 3;
      chart.append(svg('line', { x1: left, y1: ordinate, x2: right, y2: ordinate, class: 'grid-line' }), svg('text', { x: 0, y: ordinate + 3 }, number(max * (1 - index / 3))));
    }
    for (const fraction of [0, .5, 1]) {
      chart.append(svg('text', { x: left + fraction * (right - left), y: 184, 'text-anchor': fraction === 0 ? 'start' : fraction === 1 ? 'end' : 'middle' }, fraction === 1 ? labels.now : `−${number(range * (1 - fraction))}s`));
    }
    // 面积底色只覆盖已观测的连续片段，不横跨离线断档。
    const segments = [];
    for (const point of points) {
      const segment = segments.at(-1);
      if (!segment || point.time - segment.at(-1).time > 15000) segments.push([point]);
      else segment.push(point);
    }
    for (const segment of segments) if (segment.length > 1) {
      const area = `M${x(segment[0])},${bottom} ` + segment.map(point => `L${x(point)},${y({ rate: point.measured })}`).join(' ') + ` L${x(segment.at(-1))},${bottom} Z`;
      chart.append(svg('path', { d: area, fill: 'url(#trend-fill)' }));
    }
    for (let index = 1; index < points.length; index++) {
      const previous = points[index - 1], point = points[index];
      if (point.time - previous.time > 15000) continue;
      chart.append(svg('path', { d: `M${x(previous)},${y({ rate: previous.measured })} L${x(point)},${y({ rate: point.measured })}`, class: 'speed-line' }));
      if (point.estimated > 0 || previous.estimated > 0) chart.append(svg('path', { d: `M${x(previous)},${y(previous)} L${x(point)},${y(point)}`, class: 'speed-line estimated' }));
    }
    if (points.length) {
      const point = points[points.length - 1];
      chart.append(svg('circle', { cx: x(point), cy: y(point), r: 3, fill: point.estimated > 0 ? 'var(--estimate)' : 'var(--accent)' }));
    }
    // 悬浮与键盘读数直接查询当前重建的桶，不缓存已经失效的估算值。
    const cursor = svg('g', { visibility: 'hidden', class: 'chart-cursor', 'pointer-events': 'none' });
    chart.append(cursor); chart.setAttribute('tabindex', '0');
    function inspect(time) {
      if (!points.length) return;
      const point = points.reduce((best, candidate) => Math.abs(candidate.time - time) < Math.abs(best.time - time) ? candidate : best, points[0]);
      hoverTime = point.time;
      const center = x(point), boxWidth = Math.min(180, right - left), boxX = Math.max(left, Math.min(right - boxWidth, center + 8));
      const lines = [new Date(point.time).toLocaleTimeString(latest.locale, { hour12: false }), `${point.rate.toFixed(1)} tok/s`, `${labels.measured}: ${point.measured.toFixed(1)}`, `${labels.estimated}: ${point.estimated.toFixed(1)} (${point.rate ? Math.round(point.estimated * 100 / point.rate) : 0}%)`];
      cursor.replaceChildren(svg('line', { x1: center, y1: top, x2: center, y2: bottom, class: 'cursor-line' }), svg('circle', { cx: center, cy: y(point), r: 4, class: 'cursor-dot' }), svg('rect', { x: boxX, y: top + 3, width: boxWidth, height: 64, rx: 4, class: 'cursor-box' }));
      lines.forEach((line, index) => cursor.append(svg('text', { x: boxX + 8, y: top + 16 + index * 13, class: 'cursor-text' }, line)));
      cursor.setAttribute('visibility', 'visible');
    }
    chart.onpointermove = event => { const bounds = chart.getBoundingClientRect(); inspect(start + Math.max(0, Math.min(1, ((event.clientX - bounds.left) * width / bounds.width - left) / (right - left))) * range * 1000); };
    chart.onpointerleave = () => { hoverTime = undefined; cursor.setAttribute('visibility', 'hidden'); };
    chart.onkeydown = event => { if (['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) { event.preventDefault(); inspect(event.key === 'Home' ? start : event.key === 'End' ? data.now : (hoverTime ?? data.now) + (event.key === 'ArrowLeft' ? -1000 : 1000)); } };
    chart.onblur = () => { hoverTime = undefined; cursor.setAttribute('visibility', 'hidden'); };
    if (hoverTime !== undefined && hoverTime >= start) inspect(hoverTime);
    document.getElementById('chart-empty').hidden = points.length >= 2;
    text('chart-empty', labels.collecting);
    for (const button of document.querySelectorAll('[data-range]')) {
      const selected = Number(button.dataset.range) === range;
      button.classList.toggle('selected', selected);
      button.setAttribute('aria-pressed', String(selected));
    }
  }
  /** 会话列表以元数据构造 DOM，不使用 innerHTML。 */
  function drawSessions() {
    const { data, labels } = latest;
    const container = document.getElementById('sessions');
    const scroll = container.scrollTop;
    container.replaceChildren();
    text('sessions-count', `${data.sessions.length} ${labels.totalSessions}`);
    if (!data.sessions.length) {
      const empty = document.createElement('p'); empty.className = 'empty'; empty.textContent = labels.noSessions; container.append(empty);
    }
    for (const [index, session] of data.sessions.entries()) {
      const row = document.createElement('div'); row.className = 'session';
      const info = document.createElement('div'); info.className = 'session-identity';
      const ordinal = document.createElement('span'); ordinal.className = 'session-index'; ordinal.textContent = String(index + 1).padStart(2, '0'); ordinal.setAttribute('aria-hidden', 'true');
      const identity = document.createElement('div');
      const name = document.createElement('span'); name.className = 'session-name'; name.textContent = session.name || labels.unnamed; name.title = session.cwd || session.id;
      const key = document.createElement('span'); key.className = 'session-key'; key.textContent = `# ${session.id.includes('/') || session.id.includes('\\') ? session.id.split(/[\\/]/).at(-1).slice(-12) : session.id.slice(0, 8)}`;
      identity.append(name, key); info.append(ordinal, identity);
      const model = document.createElement('span'); model.className = 'session-model'; model.textContent = session.model || labels.unknownModel; model.title = model.textContent;
      const usage = document.createElement('div'); usage.className = 'session-usage';
      const output = document.createElement('span'); output.className = 'session-output'; output.textContent = number(session.output, true); output.title = `${number(session.output)} ${labels.outputUnit}`; output.dataset.unit = labels.outputUnit;
      const counts = document.createElement('span'); counts.className = 'session-counts'; counts.textContent = `${number(session.responses)} ${labels.requestUnit}`;
      usage.append(output, document.createTextNode(' '), counts);
      const value = document.createElement('div'); value.className = 'session-speed';
      const rate = document.createElement('div'); rate.className = 'session-rate'; rate.textContent = `${session.kind === 'estimated' ? '~' : ''}${session.rate.toFixed(1)} tok/s`;
      const phase = document.createElement('div'); phase.className = 'session-phase';
      const label = document.createElement('span'); label.textContent = labels[session.phase];
      const meter = svg('svg', { viewBox: '0 0 100 3', class: `session-meter ${session.kind}`, 'aria-hidden': 'true' });
      const fraction = Math.max(0, Math.min(1, session.rate / Math.max(100, data.usage.peak, data.snapshot.rate)));
      meter.append(svg('rect', { x: 0, y: 0, width: 100, height: 3, class: 'track' }), svg('rect', { x: 0, y: 0, width: fraction * 100, height: 3, class: 'progress' }));
      phase.append(label); value.append(rate, phase, meter); row.append(info, model, usage, value); container.append(row);
    }
    container.scrollTop = scroll;
  }
  /** 更新监控台，沿用 VS Code 主题颜色及用户选择的语言。 */
  function render(payload) {
    latest = payload;
    const { data, labels, context } = payload, snapshot = data.snapshot;
    document.documentElement.lang = payload.locale;
    const mapping = { 'dashboard-title': 'console', 'live-label': 'live', 'curve-title': 'curve', 'range-60': 'oneMinute', 'range-120': 'twoMinutes', 'range-300': 'fiveMinutes', 'measured-label': 'measuredPart', 'estimated-label': 'combined', 'curve-note': 'curveNote', 'source-note': 'sourceNote', 'sessions-title': 'sessions', 'usage-title': 'usage', 'output-label': 'output', 'input-label': 'input', 'responses-label': 'responses', 'average-label': 'average', 'peak-label': 'peak', 'today-peak-label': 'todayPeak', 'usage-note': 'usageNote', 'host-label': 'host', 'directory-label': 'directory', 'scope-label': 'scope', 'language-label': 'language', 'language-auto': 'auto', 'estimate-note': 'estimateNote', 'last-note': 'lastNote', 'stale-note': 'stale', 'privacy-note': 'noCosts', 'connection-title': 'connection', 'session-name-heading': 'sessions', 'session-model-heading': 'model', 'session-output-heading': 'output', 'session-rate-heading': 'rate', 'timezone-label': 'timeZone' };
    for (const [id, key] of Object.entries(mapping)) text(id, labels[key]);
    for (const [id, key] of Object.entries({ 'insights-title': 'insights', 'latency-title': 'latency', 'latency-note': 'latencyNote', 'quota-title': 'quota', 'quota-note': 'quotaNote', 'model-speeds-title': 'modelSpeeds', 'model-speeds-note': 'modelSpeedNote' })) text(id, labels[key]);
    for (const [value, key] of [['30m', 'last30m'], ['today', 'today'], ['7d', 'last7d'], ['30d', 'last30d']]) text(`usage-${value}`, labels[key]);
    const period = document.getElementById('usage-range');
    period.value = data.usage.range; period.setAttribute('aria-label', labels.usageRange);
    text('history-note', labels.historyNote);
    text('timezone-value', data.usage.timeZone);
    text('usage-timezone', `${labels.timeZone}: ${data.usage.timeZone}`);
    text('stale-note', `${labels.stale} ${labels.sessionPeriod}`);
    const history = data.history;
    const indexing = history.indexing ? `${context.enabled ? labels.indexing : labels.incomplete} · ${number(history.scanned)} / ${number(history.total)} ${labels.indexedFiles}. ${labels.incomplete}` : '';
    const warnings = [indexing, history.limited || history.readErrors ? `${labels.historyPartial} ${labels.incomplete}` : '', history.unverifiedFiles ? `${labels.historyUnverified} (${number(history.unverifiedFiles)})` : '', history.cacheError ? labels.cacheError : '', history.cacheReset ? labels.cacheReset : ''].filter(Boolean);
    text('history-status', warnings.join(' ')); document.getElementById('history-status').hidden = !warnings.length;
    for (const id of ['refresh', 'settings']) { document.getElementById(id).title = labels[id]; document.getElementById(id).setAttribute('aria-label', labels[id]); }
    const phase = context.error ? 'error' : snapshot.kind;
    document.body.dataset.state = !context.enabled ? 'disabled' : phase;
    text('rate', context.error || !context.enabled ? '—' : `${snapshot.kind === 'estimated' ? '~' : ''}${snapshot.rate.toFixed(1)}`);
    document.getElementById('rate').dataset.digits = document.getElementById('rate').textContent.length > 6 ? 'long' : 'normal';
    text('phase', !context.enabled ? labels.disabled : labels[phase]);
    document.getElementById('phase-dot').className = `dot ${phase === 'tools' ? 'tools' : ['idle', 'error'].includes(phase) ? 'idle' : ''}`;
    text('activity', `${labels.generating} ${number(snapshot.active)} · ${labels.tools} ${number(data.sessions.filter(session => session.phase === 'tools').length)}`);
    text('estimate-breakdown', `${labels.measured}: ${snapshot.measuredRate.toFixed(1)} · ${labels.estimated}: ${snapshot.estimatedRate.toFixed(1)} tok/s · ${labels.estimateShare} ${Math.round(snapshot.estimatedShare * 100)}%`);
    document.getElementById('estimate-breakdown').hidden = snapshot.estimatedRate <= 0 || !context.enabled || context.error;
    const notice = [!context.enabled ? labels.disabled : context.notice, context.limited ? labels.partial : ''].filter(Boolean).join(' ');
    text('notice', notice); document.getElementById('notice').hidden = !notice; document.getElementById('notice').classList.toggle('error', context.error);
    for (const key of ['output', 'input', 'responses']) { text(`${key}-value`, number(data.usage[key], true)); document.getElementById(`${key}-value`).title = number(data.usage[key]); }
    text('average-value', `${data.usage.average.toFixed(1)} tok/s`); text('peak-value', `${data.usage.peak.toFixed(1)} tok/s`);
    const todayPeakNode = document.getElementById('today-peak-value');
    const todayPeakVal = typeof data.usage.todayPeak === 'number' ? data.usage.todayPeak : data.usage.peak;
    todayPeakNode.textContent = `${todayPeakVal.toFixed(1)} tok/s`;
    if (todayPeakVal > 0 && data.usage.todayPeakAt) {
      const stamp = document.createElement('span');
      stamp.className = 'peak-time';
      stamp.textContent = new Date(data.usage.todayPeakAt).toLocaleTimeString(payload.locale, { hour: '2-digit', minute: '2-digit', hour12: false });
      todayPeakNode.append(stamp);
    }
    text('connection-host', context.host); text('host-value', context.host); text('directory-value', context.home); text('scope-value', context.scope === 'all' ? labels.all : labels.workspace);
    text('updated', `${labels.updated} ${new Date(data.now).toLocaleTimeString(payload.locale, { hour12: false })}`);
    // 上次调用独立展示并附时间，不参与当前读数或曲线；缺失耗时不得编造速度。
    const last = snapshot.latest;
    const hasLast = last && last.start !== undefined && last.end >= last.start && last.end <= data.now;
    text('last-note', hasLast ? `${labels.lastNote}: ${(last.output * 1000 / Math.max(500, last.end - last.start)).toFixed(1)} tok/s · ${new Date(last.end).toLocaleTimeString(payload.locale, { hour12: false })}` : '');
    document.getElementById('last-note').hidden = !hasLast || !context.enabled || context.error;
    document.getElementById('language').value = payload.selectedLanguage;
    for (const [id, key] of [['cost-title', 'apiCost'], ['cost-ordinary-label', 'ordinaryInput'], ['cost-cached-label', 'cachedInput'], ['cost-output-label', 'output'], ['cost-note', 'costNote'], ['cost-settings', 'configurePrices']]) text(id, labels[key]);
    drawChart(); drawSessions(); drawCosts(); drawQuota(); drawLatency(); drawModels();
    // 只用于宿主确认脚本收到并绘制了真实数据，不回传路径、模型或会话内容。
    api.postMessage({ type: 'rendered', locale: payload.locale, sessions: data.sessions.length, usageRange: data.usage.range, output: data.usage.output, costUSD: data.cost.usd, pricedResponses: data.cost.complete, estimatedBuckets: data.points.filter(point => point.estimated > .000001).length, measuredBuckets: data.points.filter(point => point.measured > .000001).length,
      quotaWindows: data.quota.snapshot?.windows.length || 0, latencyState: data.latency.state, latencyMs: data.latency.ms, modelCount: data.models.length });
  }
  for (const button of document.querySelectorAll('[data-range]')) button.addEventListener('click', () => {
    range = Number(button.dataset.range); api.setState({ range }); if (latest) drawChart();
  });
  for (const type of ['refresh', 'settings']) document.getElementById(type).addEventListener('click', () => api.postMessage({ type }));
  document.getElementById('cost-settings').addEventListener('click', () => api.postMessage({ type: 'prices' }));
  document.getElementById('language').addEventListener('change', event => api.postMessage({ type: 'language', value: event.target.value }));
  document.getElementById('usage-range').addEventListener('change', event => api.postMessage({ type: 'usageRange', value: event.target.value }));
  window.addEventListener('message', event => { if (event.data?.type === 'update') render(event.data.payload); });
  new ResizeObserver(() => { if (latest) drawChart(); }).observe(document.getElementById('chart'));
  api.postMessage({ type: 'ready', timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone });
})();
