/* global eda */

const form = document.querySelector('#settings');
const pickButton = document.querySelector('#pick');
const applyButton = document.querySelector('#apply');
const removeGuideButton = document.querySelector('#remove-guide');
const widthInput = document.querySelector('#width');
const unitSelect = document.querySelector('#unit');
const drawing = document.querySelector('#preview');
const dimensionDrawing = document.querySelector('#dimensions');
const issues = document.querySelector('#issues');
const status = document.querySelector('#status');
const guideNote = document.querySelector('#guide-note');
const ruleSource = document.querySelector('#rule-source');
const widthWarning = document.querySelector('#width-warning');
const fields = Object.fromEntries(['hole', 'diameter', 'pitch', 'clearance'].map(key => [key, document.getElementById(key)]));
const requestTopic = 'ez-ground-vias.v5.request';
const replyTopic = 'ez-ground-vias.v5.reply';
const eventTopic = 'ez-ground-vias.v5.event';
const bus = typeof eda === 'undefined' ? undefined : eda.sys_MessageBus;
const pending = new Map();
const mmPerMil = 0.0254;
let serial = 0;
let unit = 'mil';
let widthOverride;
const values = { hole: Number.NaN, diameter: Number.NaN, pitch: 100 * mmPerMil, clearance: 20 * mmPerMil };
let guide;
let rule;
let customDiameter = false;
let formReady = false;
let choosingOnCanvas = false;
let actionBusy = false;
let previewInFlight = 0;
let revision = 0;
let queuedRevision = 0;
let debounce;
let preview;
let validPreview = false;
let drawingMarkers = [];

function notify(message, error = false) {
	status.textContent = message;
	status.toggleAttribute('data-error', error);
}

function syncControls() {
	const locked = !formReady || actionBusy || choosingOnCanvas;
	pickButton.disabled = locked;
	unitSelect.disabled = locked;
	widthInput.disabled = locked || !guide;
	removeGuideButton.disabled = locked || !guide;
	applyButton.disabled = locked || !validPreview || !preview || (!preview.plan.placements.length && !preview.widthChanged);
	applyButton.textContent = preview?.plan.removals.length ? '重新布孔' : '应用';
	for (const input of Object.values(fields)) {
		input.disabled = locked;
	}
}

function fromMm(value) {
	return unit === 'mil' ? value / mmPerMil : value;
}

function measurement(value) {
	if (!Number.isFinite(value)) {
		return '—';
	}
	const digits = { minimumFractionDigits: 1, maximumFractionDigits: 1 };
	return `${fromMm(value).toLocaleString('zh-CN', digits)} ${unit}`;
}

function displayValue(valueMm) {
	const value = fromMm(valueMm);
	return Number.isFinite(value) ? value.toFixed(1) : '';
}

function renderInputs() {
	for (const [key, input] of Object.entries(fields)) {
		input.value = displayValue(values[key]);
	}
	const segments = guide?.path.segments;
	const actualWidth = segments?.[0]?.width;
	const commonWidth = segments?.every(segment => segment.width === actualWidth) ? actualWidth : Number.NaN;
	widthInput.value = displayValue(widthOverride ?? commonWidth);
	for (const label of document.querySelectorAll('.unit-mark')) {
		label.textContent = unit;
	}
}

function renderRule() {
	const net = guide?.net ?? 'GND';
	const scopes = { board: 'PCB 默认规则', net: `${net} 网络规则`, netClass: `${net} 网络类规则` };
	ruleSource.textContent = customDiameter ? '孔径来源 · 手动输入' : (rule ? `孔径来源 · ${scopes[rule.scope]} · ${rule.name}` : '未读取到过孔尺寸规则，请手动输入内径与外径。');
}

function request(action, payload = {}) {
	const id = ++serial;
	return new Promise((resolve, reject) => {
		const timer = window.setTimeout(() => {
			pending.delete(id);
			reject(new Error('等待编辑器响应超时。请检查当前 PCB 状态后重新打开窗口。'));
		}, 60000);
		pending.set(id, { resolve, reject, timer });
		try {
			bus.publish(requestTopic, { id, action, ...payload });
		}
		catch (error) {
			window.clearTimeout(timer);
			pending.delete(id);
			reject(error);
		}
	});
}

function resizeCanvas(canvas) {
	const width = canvas.clientWidth;
	const height = canvas.clientHeight;
	const ratio = window.devicePixelRatio || 1;
	canvas.width = Math.max(1, Math.round(width * ratio));
	canvas.height = Math.max(1, Math.round(height * ratio));
	const context = canvas.getContext('2d');
	context.setTransform(ratio, 0, 0, ratio, 0, 0);
	return { context, width, height };
}

function line(context, x1, y1, x2, y2) {
	context.beginPath();
	context.moveTo(x1, y1);
	context.lineTo(x2, y2);
	context.stroke();
}

function drawDisk(context, x, y, outer, inner, color, background) {
	context.fillStyle = color;
	context.beginPath();
	context.arc(x, y, outer, 0, 2 * Math.PI);
	context.fill();
	context.fillStyle = background;
	context.beginPath();
	context.arc(x, y, inner, 0, 2 * Math.PI);
	context.fill();
}

function drawDimensions() {
	const { context: ctx, width } = resizeCanvas(dimensionDrawing);
	const current = values;
	const dark = matchMedia('(prefers-color-scheme: dark)').matches;
	const textColor = dark ? '#dae6e2' : '#354b43';
	const left = 28;
	const right = Math.min(138, width * 0.31);
	const ratio = Math.min(0.96, Math.max(0.06, current.hole / current.diameter || 0.5));
	ctx.fillStyle = dark ? '#674635' : '#f1dcce';
	ctx.fillRect(left - 22, 30, right - left + 44, 41);

	for (const x of [left, right]) {
		drawDisk(ctx, x, 50, 15, 15 * ratio, '#bc7341', dark ? '#181c20' : '#f5f7f6');
		ctx.strokeStyle = textColor;
		line(ctx, x, 20, x, 33);
	}
	line(ctx, left, 20, right, 20);
	line(ctx, left, 20, left + 4, 17);
	line(ctx, right, 20, right - 4, 17);
	ctx.font = '11px Segoe UI, Microsoft YaHei, sans-serif';
	ctx.fillStyle = textColor;
	ctx.textAlign = 'center';
	ctx.fillText(`中心距 ${measurement(current.pitch)}`, (left + right) / 2, 13);
	ctx.textAlign = 'start';
	const offset = right + 34;
	ctx.fillText(`内径 ${measurement(current.hole)}`, offset, 36);
	ctx.fillText(`外径 ${measurement(current.diameter)}`, offset, 55);
	if (guide) {
		const narrowest = widthOverride ?? Math.min(...guide.path.segments.map(segment => segment.width));
		const margin = (narrowest - current.diameter) / 2;
		const label = margin < 0 ? '铜环最大单侧超出' : '最小铜边余量';
		ctx.fillText(`${label} ${measurement(Math.abs(margin))}`, offset, 74);
	}
}

function drawPreview() {
	const { context: ctx, width, height } = resizeCanvas(drawing);
	drawingMarkers = [];
	if (!preview) {
		return;
	}
	const { path, plan, settings: appliedSettings } = preview;
	const pts = path.vertices;
	const pad = Math.max(appliedSettings.diameter, ...path.segments.map(segment => segment.width)) / 2;
	const minX = Math.min(...pts.map(point => point.x)) - pad;
	const maxX = Math.max(...pts.map(point => point.x)) + pad;
	const minY = Math.min(...pts.map(point => point.y)) - pad;
	const maxY = Math.max(...pts.map(point => point.y)) + pad;
	const scale = Math.max(1e-6, Math.min((width - 34) / (maxX - minX), (height - 30) / (maxY - minY)));
	const originX = (width - (maxX - minX) * scale) / 2;
	const originY = (height - (maxY - minY) * scale) / 2;
	const x = point => (point.x - minX) * scale + originX;
	const y = point => (maxY - point.y) * scale + originY;

	ctx.lineCap = 'round';
	ctx.strokeStyle = '#965839';
	for (const segment of path.segments) {
		ctx.lineWidth = Math.max(2, segment.width * scale);
		line(ctx, x(segment.start), y(segment.start), x(segment.end), y(segment.end));
	}
	const outer = Math.max(3, appliedSettings.diameter * scale / 2);
	const inner = Math.max(1, outer * appliedSettings.hole / appliedSettings.diameter);
	ctx.strokeStyle = '#f29a58';
	ctx.lineWidth = 1.5;
	for (const point of plan.removals) {
		const radius = Math.max(4, point.diameter * scale / 2, outer + 2);
		ctx.beginPath();
		ctx.arc(x(point), y(point), radius, 0, 2 * Math.PI);
		ctx.stroke();
		drawingMarkers.push({ point, x: x(point), y: y(point), hit: radius });
	}
	for (const point of plan.placements) {
		drawDisk(ctx, x(point), y(point), outer, inner, '#ffd459', '#152124');
		drawingMarkers.push({ point, x: x(point), y: y(point), hit: Math.max(8, outer) });
	}
	ctx.lineWidth = 2;
	ctx.strokeStyle = '#f57582';
	for (const point of plan.skipped) {
		const px = x(point);
		const py = y(point);
		line(ctx, px - 4, py - 4, px + 4, py + 4);
		line(ctx, px - 4, py + 4, px + 4, py - 4);
		drawingMarkers.push({ point, x: px, y: py, hit: 8 });
	}
}

function drawIssues(data) {
	issues.replaceChildren();
	for (const { point, description } of data) {
		const button = document.createElement('button');
		button.type = 'button';
		button.textContent = description;
		button.title = `定位到 (${measurement(point.x)}, ${measurement(point.y)})`;
		button.addEventListener('click', () => locate(point));
		issues.append(button);
	}
	issues.hidden = data.length === 0;
}

function renderGuide() {
	const selection = document.querySelector('#selection');
	const length = document.querySelector('#length');
	if (guide) {
		const { layer, path, net } = guide;
		const layerName = guide.layerName ?? (layer === 1 ? '顶层' : (layer === 2 ? '底层' : `内层 ${layer - 14}`));
		const segments = path.closed ? '闭环' : `${path.segments.length} 段`;
		selection.textContent = [net, layerName, segments].join(' · ');
		length.textContent = `路径 ${measurement(path.length)}`;
	}
	else {
		selection.textContent = '未选地线';
		length.textContent = '';
	}
	const note = guide?.message || '';
	guideNote.textContent = note;
	guideNote.hidden = !note;
}

function clearPreview() {
	previewInFlight = 0;
	preview = undefined;
	invalidatePreview();
	for (const [id, label] of [['new-count', '新孔'], ['remove-count', '移除旧孔'], ['skip-count', '跳过']]) {
		document.getElementById(id).textContent = `${label} —`;
	}
	document.querySelector('#spacing').textContent = '点击预览中的孔位可定位到 PCB。';
	drawIssues([]);
	drawPreview();
}

function clearGuide(message) {
	guide = undefined;
	widthOverride = undefined;
	choosingOnCanvas = false;
	clearPreview();
	renderInputs();
	renderGuide();
	drawDimensions();
	syncControls();
	notify(message);
}

function showState(state) {
	formReady = true;
	choosingOnCanvas = false;
	guide = state.path ? state : undefined;
	widthOverride = undefined;
	rule = state.rule;
	if (!customDiameter) {
		values.hole = rule?.hole ?? Number.NaN;
		values.diameter = rule?.diameter ?? Number.NaN;
	}
	clearPreview();
	renderInputs();
	renderRule();
	renderGuide();
	if (!guide && state.message) {
		guideNote.textContent = state.message;
		guideNote.hidden = false;
	}
	schedulePreview();
}

function renderSpacing() {
	const spacing = document.querySelector('#spacing');
	if (preview) {
		spacing.textContent = `最长未布孔段 ${measurement(preview.plan.largestGap)} · 点击标记定位到 PCB`;
	}
}

function showPreview(value) {
	preview = value;
	validPreview = true;
	drawing.removeAttribute('data-outdated');
	const { plan } = value;
	widthWarning.hidden = !plan.overhangCount;
	widthWarning.textContent = plan.overhangCount ? `${plan.overhangCount} 颗过孔的铜环会伸出导引铜线。孔位仍沿导引中心线放置。` : '';
	renderGuide();
	document.querySelector('#new-count').textContent = `新孔 ${plan.placements.length}`;
	document.querySelector('#remove-count').textContent = `移除旧孔 ${plan.removals.length}`;
	document.querySelector('#skip-count').textContent = `跳过 ${plan.skipped.length}`;
	renderSpacing();
	drawIssues(plan.skipped.map(point => ({ point, description: `${point.reason} · ${measurement(point.along)}` })));
	drawDimensions();
	drawPreview();
	if (!plan.placements.length) {
		notify(value.widthChanged ? '没有可放置的新孔。本次只改变线宽，保留旧孔。' : '没有可放置的新孔，请检查跳孔原因或调整尺寸。');
	}
	else {
		notify('预览已更新');
	}
}

function invalidatePreview() {
	validPreview = false;
	widthWarning.hidden = true;
	drawing.toggleAttribute('data-outdated', Boolean(preview));
	queuedRevision = 0;
	window.clearTimeout(debounce);
	return ++revision;
}

function schedulePreview() {
	const requested = invalidatePreview();
	drawDimensions();
	syncControls();
	if (choosingOnCanvas || !guide) {
		if (!choosingOnCanvas) {
			notify('请拾取 PCB 上已分配网络的铜线。');
		}
		return;
	}
	const { hole, diameter, pitch, clearance } = values;
	if (widthOverride !== undefined && (!Number.isFinite(widthOverride) || widthOverride <= 0)) {
		notify('导引线宽须大于 0。留空可保留现有线宽。', true);
		return;
	}
	if (!Object.values(values).every(Number.isFinite) || hole <= 0 || diameter <= hole || pitch <= 0 || clearance < 0) {
		notify('请填写有效参数。外径须大于内径，孔中心距须大于 0。', true);
		return;
	}
	notify('正在更新预览…');
	debounce = window.setTimeout(() => {
		if (requested === revision) {
			queuedRevision = requested;
			void refreshPreview();
		}
	}, 150);
}

async function refreshPreview() {
	if (previewInFlight || actionBusy || !queuedRevision) {
		return;
	}
	const requested = queuedRevision;
	queuedRevision = 0;
	previewInFlight = requested;
	syncControls();
	try {
		const result = await request('preview', { settings: { ...values, width: widthOverride } });
		if (requested === revision) {
			showPreview(result);
		}
	}
	catch (error) {
		if (requested === revision) {
			notify(error.message, true);
		}
	}
	finally {
		if (previewInFlight === requested) {
			previewInFlight = 0;
			syncControls();
			void refreshPreview();
		}
	}
}

async function locate(point) {
	if (actionBusy || !formReady) {
		return;
	}
	try {
		await request('locate', { point: { x: point.x, y: point.y } });
	}
	catch (error) {
		notify(error.message, true);
	}
}

async function pickGuide() {
	if (actionBusy || choosingOnCanvas) {
		return;
	}
	const previousPreviewWasValid = validPreview;
	actionBusy = true;
	previewInFlight = 0;
	invalidatePreview();
	syncControls();
	try {
		choosingOnCanvas = true;
		await request('pick');
	}
	catch (error) {
		choosingOnCanvas = false;
		validPreview = previousPreviewWasValid;
		drawing.toggleAttribute('data-outdated', Boolean(preview) && !validPreview);
		notify(error.message, true);
		return;
	}
	finally {
		actionBusy = false;
		syncControls();
		void refreshPreview();
	}
}

async function apply() {
	if (actionBusy || choosingOnCanvas || !validPreview || !preview || (!preview.plan.placements.length && !preview.widthChanged)) {
		return;
	}
	actionBusy = true;
	const appliedGuide = guide;
	invalidatePreview();
	syncControls();
	notify('正在应用变更…');
	try {
		const result = await request('apply', { token: preview.token });
		if (result.status === 'stale' && guide === appliedGuide) {
			showPreview(result.preview);
			notify('PCB 已变，已更新孔位。请核对预览后应用。');
			return;
		}
		if (result.status === 'applied') {
			const changes = [];
			if (result.widthChanged) {
				changes.push('已调整导引线宽');
				if (guide === appliedGuide && guide) {
					guide.path = preview.path;
					widthOverride = undefined;
					renderInputs();
				}
			}
			if (result.removed) {
				changes.push(`已移除 ${result.removed} 颗旧孔`);
			}
			if (result.count) {
				changes.push(`已放置 ${result.count} 颗新孔`);
			}
			if (guide === appliedGuide && preview) {
				preview.plan.removals = [];
				widthWarning.hidden = !preview.plan.overhangCount;
				document.querySelector('#remove-count').textContent = `已移除旧孔 ${result.removed}`;
				drawPreview();
			}
			drawing.removeAttribute('data-outdated');
			notify(`${changes.join('，')}。在 PCB 画布按一次 Ctrl+Z 可撤销。`);
		}
	}
	catch (error) {
		notify(error.message, true);
	}
	finally {
		actionBusy = false;
		syncControls();
	}
}

async function removeGuide() {
	if (actionBusy || choosingOnCanvas || !guide) {
		return;
	}
	actionBusy = true;
	previewInFlight = 0;
	invalidatePreview();
	syncControls();
	notify('正在移除导引铜线…');
	try {
		const message = await request('removeGuide');
		if (guide) {
			clearGuide(message);
		}
	}
	catch (error) {
		if (guide) {
			schedulePreview();
		}
		notify(error.message, true);
	}
	finally {
		actionBusy = false;
		syncControls();
	}
}

if (bus) {
	const replies = bus.subscribe(replyTopic, (message) => {
		const task = pending.get(message.id);
		if (!task) {
			return;
		}
		pending.delete(message.id);
		window.clearTimeout(task.timer);
		if (message.error) {
			task.reject(new Error(message.error));
		}
		else {
			task.resolve(message.value);
		}
	});
	const updates = bus.subscribe(eventTopic, (event) => {
		if (event.action === 'guide') {
			showState(event.state);
		}
		else if (event.action === 'guideRemoved') {
			clearGuide(event.message);
		}
		else if (event.action === 'resume') {
			choosingOnCanvas = false;
			schedulePreview();
			if (event.error) {
				notify(event.error, true);
			}
		}
	});
	window.addEventListener('pagehide', () => {
		replies.cancel();
		updates.cancel();
	}, { once: true });
	void request('ready').then(showState).catch(error => notify(error.message, true));
}
else {
	notify('请从嘉立创 EDA 的「沿地线布孔」菜单打开。', true);
}

form.addEventListener('input', (event) => {
	const key = event.target.id;
	if (key === 'width') {
		const value = widthInput.valueAsNumber;
		widthOverride = widthInput.value === '' && !widthInput.validity?.badInput ? undefined : (unit === 'mil' ? value * mmPerMil : value);
		schedulePreview();
		return;
	}
	if (!Object.hasOwn(fields, key)) {
		return;
	}
	const value = fields[key].valueAsNumber;
	const displayed = unit === 'mil' && (key === 'pitch' || key === 'clearance') ? Number(value.toFixed(1)) : value;
	values[key] = unit === 'mil' ? displayed * mmPerMil : displayed;
	if (key === 'hole' || key === 'diameter') {
		customDiameter = true;
		renderRule();
	}
	schedulePreview();
});
form.addEventListener('submit', event => event.preventDefault());
for (const [key, field] of Object.entries(fields)) {
	field.addEventListener('blur', () => {
		field.value = displayValue(values[key]);
	});
}
widthInput.addEventListener('blur', () => {
	if (widthOverride !== undefined && Number.isFinite(widthOverride)) {
		widthInput.value = displayValue(widthOverride);
	}
});

unitSelect.addEventListener('change', () => {
	unit = unitSelect.value;
	renderInputs();
	renderGuide();
	renderSpacing();
	drawDimensions();
	if (validPreview && preview) {
		drawIssues(preview.plan.skipped.map(point => ({ point, description: `${point.reason} · ${measurement(point.along)}` })));
	}
});
pickButton.addEventListener('click', pickGuide);
applyButton.addEventListener('click', apply);
removeGuideButton.addEventListener('click', removeGuide);

drawing.addEventListener('click', (event) => {
	let target;
	let nearest = Infinity;
	for (const marker of drawingMarkers) {
		const gap = Math.hypot(marker.x - event.offsetX, marker.y - event.offsetY);
		if (gap < nearest && gap <= marker.hit) {
			target = marker;
			nearest = gap;
		}
	}
	if (target) {
		void locate(target.point);
	}
});
const observer = new ResizeObserver(() => {
	drawDimensions();
	drawPreview();
});
observer.observe(dimensionDrawing);
observer.observe(drawing);
