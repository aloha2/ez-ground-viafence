/* global eda */

const form = document.querySelector('#settings');
const pickButton = document.querySelector('#pick');
const pickLabel = document.querySelector('#pick-label');
const useSelectionButton = document.querySelector('#use-selection');
const retryPreviewButton = document.querySelector('#retry-preview');
const applyButton = document.querySelector('#apply');
const removeGuideButton = document.querySelector('#remove-guide');
const removeViasButton = document.querySelector('#remove-vias');
const widthInput = document.querySelector('#width');
const matchWidthButton = document.querySelector('#match-width');
const layerSelect = document.querySelector('#trace-layer');
const unitSelect = document.querySelector('#unit');
const drawing = document.querySelector('#preview');
const dimensionDrawing = document.querySelector('#dimensions');
const issues = document.querySelector('#issues');
const status = document.querySelector('#status');
const guideNote = document.querySelector('#guide-note');
const fields = Object.fromEntries(['hole', 'diameter', 'pitch', 'clearance'].map(key => [key, document.getElementById(key)]));
const requestTopic = 'ez-ground-vias.v5_5.request';
const replyTopic = 'ez-ground-vias.v5_5.reply';
const eventTopic = 'ez-ground-vias.v5_5.event';
const bus = typeof eda === 'undefined' ? undefined : eda.sys_MessageBus;
const pending = new Map();
const mmPerMil = 0.0254;
const fallbackClearance = 20 * mmPerMil;
let serial = 0;
let unit = 'mil';
let projectId;
let preferences = {};
let widthOverride;
let layerOverride;
let copperLayers = [];
const values = { hole: Number.NaN, diameter: Number.NaN, pitch: 100 * mmPerMil, clearance: fallbackClearance };
let guide;
let customDiameter = false;
let customClearance = false;
let formReady = false;
let choosingOnCanvas = false;
let offeredSelection;
let selectionError = '';
let previewFailed = false;
let actionBusy = false;
let previewInFlight = 0;
let revision = 0;
let queuedPreview;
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
	const targetPending = offeredSelection !== undefined || Boolean(selectionError);
	pickButton.disabled = !formReady || actionBusy;
	pickLabel.textContent = choosingOnCanvas ? '取消拾取' : '拾取地线';
	pickButton.toggleAttribute('data-picking', choosingOnCanvas);
	useSelectionButton.hidden = offeredSelection === undefined;
	useSelectionButton.disabled = actionBusy;
	retryPreviewButton.hidden = !previewFailed || !guide || targetPending;
	retryPreviewButton.disabled = locked;
	unitSelect.disabled = locked;
	widthInput.disabled = locked || !guide || Boolean(selectionError);
	matchWidthButton.disabled = widthInput.disabled || !Number.isFinite(values.diameter) || values.diameter <= 0;
	layerSelect.disabled = widthInput.disabled || !copperLayers.some(layer => !layer.locked && layer.id !== guide.layer);
	removeGuideButton.disabled = locked || !guide || targetPending || Boolean(previewInFlight);
	removeViasButton.disabled = removeGuideButton.disabled;
	applyButton.disabled = locked || targetPending || !validPreview || !preview
		|| ((!preview.plan.placements.length || preview.viasUnchanged) && !preview.widthChanged && !preview.layerChanged);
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

function currentWidth() {
	const segments = guide?.path.segments;
	const width = segments?.[0]?.width;
	return segments?.every(segment => segment.width === width) ? width : Number.NaN;
}

function changesWidth(width) {
	return Number.isFinite(width) && width > 0 && Boolean(guide?.path.segments.some(segment => Math.abs(segment.width - width) > 1e-9));
}

function renderInputs() {
	for (const [key, input] of Object.entries(fields)) {
		input.value = displayValue(values[key]);
	}
	widthInput.value = displayValue(widthOverride ?? currentWidth());
	for (const label of document.querySelectorAll('.unit-mark')) {
		label.textContent = unit;
	}
}

function request(action, payload = {}) {
	const id = ++serial;
	return new Promise((resolve, reject) => {
		const timer = window.setTimeout(() => {
			pending.delete(id);
			reject(new Error('编辑器响应超时。'));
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
	if (guide && !selectionError) {
		const segments = validPreview ? preview.path.segments : guide.path.segments;
		const narrowest = widthOverride ?? Math.min(...segments.map(segment => segment.width));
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
	for (const point of preview.viasUnchanged ? [] : plan.removals) {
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

function renderIssues(skipped) {
	const counts = new Map();
	for (const { reason } of skipped) {
		counts.set(reason, (counts.get(reason) ?? 0) + 1);
	}
	issues.replaceChildren(...Array.from(counts, ([reason, count]) => {
		const item = document.createElement('li');
		item.textContent = `${reason} · ${count} 处`;
		return item;
	}));
	issues.hidden = counts.size === 0;
}

function layerName(id) {
	return copperLayers.find(layer => layer.id === id)?.name ?? (id === 1 ? '顶层' : (id === 2 ? '底层' : `内层 ${id - 14}`));
}

function renderLayerOptions() {
	const options = guide ? copperLayers : [];
	const current = guide?.layer;
	const selected = layerOverride ?? current;
	const items = options.some(layer => layer.id === current) ? options : [{ id: current ?? '', name: current === undefined ? '—' : layerName(current) }, ...options];
	layerSelect.replaceChildren(...items.map((layer) => {
		const option = document.createElement('option');
		option.value = String(layer.id);
		option.textContent = layer.name;
		option.disabled = Boolean(layer.locked && layer.id !== current);
		return option;
	}));
	layerSelect.value = String(selected ?? '');
}

function renderGuide() {
	const selection = document.querySelector('#selection');
	const length = document.querySelector('#length');
	if (guide && !selectionError) {
		const { layer, path, net } = guide;
		const segments = path.closed ? '闭环' : `${path.segments.length} 段`;
		selection.textContent = [net, layerName(layer), segments].join(' · ');
		length.textContent = `路径 ${measurement(path.length)}`;
	}
	else {
		selection.textContent = guide && selectionError ? '当前选区不可用' : '未选地线';
		length.textContent = '';
	}
	const note = selectionError || guide?.message || '';
	guideNote.textContent = note;
	guideNote.hidden = !note;
	guideNote.toggleAttribute('data-attention', Boolean(selectionError));
}

function clearPreview() {
	previewInFlight = 0;
	preview = undefined;
	invalidatePreview();
	for (const [id, label] of [['new-count', '将放置'], ['remove-count', '将移除'], ['skip-count', '跳过']]) {
		document.getElementById(id).textContent = `${label} —`;
	}
	renderIssues([]);
	drawPreview();
}

function clearGuide(message) {
	guide = undefined;
	offeredSelection = undefined;
	selectionError = '';
	widthOverride = undefined;
	layerOverride = undefined;
	choosingOnCanvas = false;
	clearPreview();
	renderInputs();
	renderGuide();
	renderLayerOptions();
	drawDimensions();
	syncControls();
	notify(message);
}

function remember(changes) {
	if (!projectId)
		return;
	const next = { ...preferences, ...changes };
	for (const key of Object.keys(next)) {
		if (next[key] === undefined)
			delete next[key];
	}
	if (Object.keys(changes).every(key => next[key] === preferences[key]))
		return;
	preferences = next;
	void request('savePreferences', { projectId, preferences }).catch(error => notify(error.message, true));
}

function restorePreferences(state) {
	projectId = state.projectId;
	const stored = state.preferences ?? {};
	if (stored.unit === 'mm' || stored.unit === 'mil') {
		preferences.unit = unit = unitSelect.value = stored.unit;
	}
	if (Number.isFinite(stored.pitch) && stored.pitch > 0)
		preferences.pitch = values.pitch = stored.pitch;
	if (Number.isFinite(stored.clearance) && stored.clearance >= 0) {
		preferences.clearance = values.clearance = stored.clearance;
		customClearance = true;
	}
	if (Number.isFinite(stored.hole) && Number.isFinite(stored.diameter) && stored.hole > 0 && stored.diameter > stored.hole) {
		preferences.hole = values.hole = stored.hole;
		preferences.diameter = values.diameter = stored.diameter;
		customDiameter = true;
	}
	if (Number.isFinite(stored.width) && stored.width > 0)
		preferences.width = stored.width;
	if (Number.isInteger(stored.layer))
		preferences.layer = stored.layer;
}

function showState(state) {
	formReady = true;
	choosingOnCanvas = false;
	guide = state.path ? state : undefined;
	selectionError = !state.path ? state.message || '' : '';
	widthOverride = undefined;
	layerOverride = undefined;
	copperLayers = state.layers ?? [];
	if (guide && changesWidth(preferences.width))
		widthOverride = preferences.width;
	if (guide && preferences.layer !== guide.layer && copperLayers.some(layer => layer.id === preferences.layer && !layer.locked)) {
		layerOverride = preferences.layer;
	}
	if (!customDiameter) {
		values.hole = state.rule?.hole ?? Number.NaN;
		values.diameter = state.rule?.diameter ?? Number.NaN;
	}
	if (!customClearance) {
		values.clearance = state.clearanceDefault ?? fallbackClearance;
	}
	// Remember the displayed rule defaults as well as explicit edits.
	const defaults = {};
	if (!customDiameter && Number.isFinite(values.hole) && values.hole > 0 && values.diameter > values.hole) {
		defaults.hole = values.hole;
		defaults.diameter = values.diameter;
	}
	if (!customClearance)
		defaults.clearance = values.clearance;
	remember(defaults);
	clearPreview();
	renderInputs();
	renderGuide();
	renderLayerOptions();
	schedulePreview();
}

function showPreview(value, message = '') {
	preview = value;
	validPreview = true;
	drawing.removeAttribute('data-outdated');
	const { plan } = value;
	if (guide) {
		guide.path = value.guidePath;
		guide.source = value.source;
		guide.net = value.net;
		if (value.layer !== guide.layer) {
			guide.layer = value.layer;
			if (layerOverride === value.layer) {
				layerOverride = undefined;
			}
			renderLayerOptions();
		}
		if (widthOverride === undefined && document.activeElement !== widthInput) {
			widthInput.value = displayValue(currentWidth());
		}
	}
	renderGuide();
	document.querySelector('#new-count').textContent = `${value.viasUnchanged ? '现有孔' : '将放置'} ${plan.placements.length}`;
	document.querySelector('#remove-count').textContent = `将移除 ${value.viasUnchanged ? 0 : plan.removals.length}`;
	document.querySelector('#skip-count').textContent = `跳过 ${plan.skipped.length}`;
	renderIssues(plan.skipped);
	drawDimensions();
	drawPreview();
	const guideChanged = value.widthChanged || value.layerChanged;
	let detail = '';
	if (!plan.placements.length) {
		detail = guideChanged ? '无可用孔位 · 将只修改导线' : '无可用孔位，请调整参数。';
	}
	else if (value.viasUnchanged && !guideChanged) {
		detail = '孔位和尺寸无需更改';
	}
	notify([message, detail].filter(Boolean).join(' · '));
}

function invalidatePreview() {
	validPreview = false;
	previewFailed = false;
	drawing.toggleAttribute('data-outdated', Boolean(preview));
	queuedPreview = undefined;
	window.clearTimeout(debounce);
	return ++revision;
}

function schedulePreview(message = '') {
	const requested = invalidatePreview();
	drawDimensions();
	syncControls();
	if (choosingOnCanvas || selectionError || offeredSelection !== undefined || !guide) {
		notify(message);
		return;
	}
	const { hole, diameter, pitch, clearance } = values;
	if (widthOverride !== undefined && (!Number.isFinite(widthOverride) || widthOverride <= 0)) {
		notify([message, '导线宽度须大于 0。留空可保留现有线宽。'].filter(Boolean).join(' · '), true);
		return;
	}
	if (!Object.values(values).every(Number.isFinite) || hole <= 0 || diameter <= hole || pitch <= 0 || clearance < 0) {
		notify([message, '请输入有效的孔径和间距。'].filter(Boolean).join(' · '), true);
		return;
	}
	notify(message || '正在更新预览…');
	debounce = window.setTimeout(() => {
		if (requested === revision) {
			queuedPreview = { revision: requested, message };
			void refreshPreview();
		}
	}, 150);
}

async function refreshPreview() {
	if (previewInFlight || actionBusy || !queuedPreview) {
		return;
	}
	const { revision: requested, message } = queuedPreview;
	queuedPreview = undefined;
	previewInFlight = requested;
	syncControls();
	try {
		const result = await request('preview', { settings: { ...values, width: widthOverride, layer: layerOverride } });
		if (requested === revision) {
			showPreview(result, message);
		}
	}
	catch (error) {
		if (requested === revision) {
			previewFailed = true;
			notify([message, error.message].filter(Boolean).join(' · '), true);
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
	if (actionBusy) {
		return;
	}
	const cancel = choosingOnCanvas;
	actionBusy = true;
	if (!cancel) {
		choosingOnCanvas = true;
	}
	previewInFlight = 0;
	offeredSelection = undefined;
	selectionError = '';
	invalidatePreview();
	renderGuide();
	syncControls();
	try {
		await request(cancel ? 'cancelPick' : 'pick');
		if (cancel) {
			choosingOnCanvas = false;
			schedulePreview();
		}
		else if (choosingOnCanvas) {
			notify('在画布上单击一段铜线。');
		}
	}
	catch (error) {
		if (!cancel) {
			choosingOnCanvas = false;
			schedulePreview();
		}
		notify(error.message, true);
	}
	finally {
		actionBusy = false;
		syncControls();
		acceptSelectionIfReady();
		void refreshPreview();
	}
}

async function acceptSelection() {
	if (actionBusy || offeredSelection === undefined) {
		return;
	}
	const selectionId = offeredSelection;
	offeredSelection = undefined;
	actionBusy = true;
	previewInFlight = 0;
	invalidatePreview();
	syncControls();
	try {
		const state = await request('useSelection', { selectionId });
		if (state) {
			showState(state);
		}
		else {
			schedulePreview();
		}
	}
	catch (error) {
		if (offeredSelection === undefined && !selectionError) {
			selectionError = error.message;
			clearPreview();
			renderGuide();
			drawDimensions();
			notify('');
		}
	}
	finally {
		actionBusy = false;
		syncControls();
		acceptSelectionIfReady();
		void refreshPreview();
	}
}

function acceptSelectionIfReady() {
	const layerChanged = layerOverride !== undefined && layerOverride !== guide?.layer;
	if (choosingOnCanvas || (!changesWidth(widthOverride) && !layerChanged)) {
		void acceptSelection();
	}
}

async function apply() {
	if (applyButton.disabled) {
		return;
	}
	actionBusy = true;
	const appliedGuide = guide;
	invalidatePreview();
	syncControls();
	notify('正在应用变更…');
	try {
		const result = await request('apply', { token: preview.token });
		if (result.status === 'refresh') {
			schedulePreview();
			return;
		}
		if (result.status === 'stale' && guide === appliedGuide) {
			showPreview(result.preview);
			if (result.preview.widthChanged || result.preview.layerChanged || (result.preview.plan.placements.length && !result.preview.viasUnchanged)) {
				notify('PCB 已变化，请核对新预览。');
			}
			return;
		}
		if (result.status === 'applied') {
			const changes = [];
			if (result.widthChanged) {
				changes.push('已调整导线宽度');
			}
			if (result.layerChanged) {
				changes.push(`已将导线移到${layerName(result.layer)}`);
			}
			if (result.removed) {
				changes.push(`已移除 ${result.removed} 颗旧孔`);
			}
			if (result.count) {
				changes.push(`已放置 ${result.count} 颗新孔`);
			}
			if (guide && guide === appliedGuide && preview) {
				guide.path = result.path;
				guide.layer = result.layer;
				guide.source = result.source;
				preview.path = result.path;
				widthOverride = undefined;
				layerOverride = undefined;
				renderGuide();
				renderInputs();
				renderLayerOptions();
				preview.plan.removals = [];
				document.querySelector('#new-count').textContent = result.count ? `已放置 ${result.count}` : `现有孔 ${preview.plan.placements.length}`;
				document.querySelector('#remove-count').textContent = `已移除 ${result.removed}`;
				drawPreview();
			}
			drawing.removeAttribute('data-outdated');
			notify(`${changes.join(' · ')} · Ctrl+Z 可撤销${result.guideMessage ? `。${result.guideMessage}` : ''}`);
		}
	}
	catch (error) {
		previewFailed = true;
		notify(error.message, true);
	}
	finally {
		actionBusy = false;
		syncControls();
		acceptSelectionIfReady();
		void refreshPreview();
	}
}

async function removeGuide() {
	if (removeGuideButton.disabled || !guide) {
		return;
	}
	actionBusy = true;
	previewInFlight = 0;
	invalidatePreview();
	syncControls();
	notify('正在移除导引铜线…');
	try {
		const message = await request('removeGuide', { source: guide.source });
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
		acceptSelectionIfReady();
		void refreshPreview();
	}
}

async function removeVias() {
	if (removeViasButton.disabled || !guide) {
		return;
	}
	const target = guide;
	actionBusy = true;
	syncControls();
	try {
		const count = await request('removeVias', { source: target.source });
		if (count > 0) {
			clearPreview();
			schedulePreview(`已移除 ${count} 颗过孔 · 在 PCB 画布按 Ctrl+Z 撤销`);
		}
		else {
			notify('沿线没有可移除的过孔。');
		}
	}
	catch (error) {
		if (guide === target) {
			schedulePreview();
		}
		notify(error.message, true);
	}
	finally {
		actionBusy = false;
		syncControls();
		acceptSelectionIfReady();
		void refreshPreview();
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
		if (event.action === 'pickFinished') {
			choosingOnCanvas = false;
			if (event.state) {
				showState(event.state);
			}
			else {
				schedulePreview(event.message);
			}
		}
		else if (event.action === 'selection') {
			offeredSelection = event.selectionId;
			selectionError = '';
			renderGuide();
			syncControls();
			acceptSelectionIfReady();
		}
		else if (event.action === 'selectionCleared') {
			const wasPending = offeredSelection !== undefined || Boolean(selectionError);
			offeredSelection = undefined;
			selectionError = event.error || '';
			if (selectionError) {
				clearPreview();
				drawDimensions();
				notify('');
			}
			renderGuide();
			syncControls();
			if (wasPending && !selectionError && !validPreview && !actionBusy && !choosingOnCanvas) {
				schedulePreview();
			}
		}
		else if (event.action === 'guideRemoved') {
			clearGuide(event.message);
		}
		else if (event.action === 'resume') {
			schedulePreview();
		}
	});
	window.addEventListener('pagehide', () => {
		replies.cancel();
		updates.cancel();
	}, { once: true });
	void request('ready').then((state) => {
		restorePreferences(state);
		if (state.about) {
			const about = document.getElementById('about');
			about.textContent = `v${state.about.version} · ${state.about.publisher}`;
			about.title = state.about.name;
			about.hidden = false;
		}
		showState(state);
	}).catch(error => notify(error.message, true));
}
else {
	notify('请从嘉立创 EDA 的「沿地线布孔」菜单打开。', true);
}

form.addEventListener('input', (event) => {
	const key = event.target.id;
	if (key === 'width') {
		const value = widthInput.valueAsNumber;
		const shownWidth = displayValue(currentWidth());
		const matchesBoard = shownWidth !== '' && value === Number(shownWidth);
		const cleared = widthInput.value === '' && !widthInput.validity?.badInput;
		widthOverride = matchesBoard || cleared ? undefined : (unit === 'mil' ? value * mmPerMil : value);
		if (cleared)
			remember({ width: undefined });
		else if (Number.isFinite(value) && value > 0)
			remember({ width: matchesBoard ? currentWidth() : widthOverride });
		acceptSelectionIfReady();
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
		if (Number.isFinite(values.hole) && values.hole > 0 && Number.isFinite(values.diameter) && values.diameter > values.hole) {
			remember({ hole: values.hole, diameter: values.diameter });
		}
	}
	else if (key === 'clearance') {
		customClearance = true;
		if (Number.isFinite(values.clearance) && values.clearance >= 0)
			remember({ clearance: values.clearance });
	}
	else if (Number.isFinite(values.pitch) && values.pitch > 0) {
		remember({ pitch: values.pitch });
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
	remember({ unit });
	renderInputs();
	renderGuide();
	drawDimensions();
});
pickButton.addEventListener('click', pickGuide);
useSelectionButton.addEventListener('click', acceptSelection);
retryPreviewButton.addEventListener('click', () => schedulePreview());
applyButton.addEventListener('click', apply);
removeGuideButton.addEventListener('click', removeGuide);
removeViasButton.addEventListener('click', removeVias);
matchWidthButton.addEventListener('click', () => {
	if (!matchWidthButton.disabled) {
		widthOverride = changesWidth(values.diameter) ? values.diameter : undefined;
		widthInput.value = displayValue(values.diameter);
		remember({ width: values.diameter });
		acceptSelectionIfReady();
		schedulePreview();
	}
});
layerSelect.addEventListener('change', () => {
	const layer = Number(layerSelect.value);
	layerOverride = layer === guide.layer ? undefined : layer;
	remember({ layer });
	acceptSelectionIfReady();
	schedulePreview();
});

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
