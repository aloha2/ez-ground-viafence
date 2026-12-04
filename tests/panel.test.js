import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
// eslint-disable-next-line test/no-import-node-test -- Use the project's Node.js test runner.
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';

const code = readFileSync(new URL('../iframe/panel.js', import.meta.url), 'utf8');
const path = {
	vertices: [{ x: 0, y: 0 }, { x: 2, y: 0 }],
	segments: [{ start: { x: 0, y: 0 }, end: { x: 2, y: 0 }, width: 0.8 }],
	length: 2,
	closed: false,
};
const rule = { name: 'viaSize', scope: 'board', hole: 0.2032, diameter: 0.4064 };

function fixture(ready) {
	const elements = new Map();
	const topics = new Map();
	const timers = new Map();
	const requests = [];
	let timerId = 0;
	const noOp = () => {};
	function element(selector) {
		if (!elements.has(selector)) {
			const events = new Map();
			const attributes = new Set();
			const element = {
				events,
				attributes,
				value: '',
				clientWidth: 500,
				clientHeight: 170,
				addEventListener: (event, fn) => events.set(event, fn),
				toggleAttribute: (name, enabled) => enabled ? attributes.add(name) : attributes.delete(name),
				removeAttribute: name => attributes.delete(name),
				replaceChildren: (...children) => { element.children = children; },
				append: noOp,
				getContext: () => new Proxy({}, { get: () => noOp }),
			};
			elements.set(selector, element);
		}
		return elements.get(selector);
	}
	const reply = (request, value) => topics.get('ez-ground-vias.v5_5.reply')({ id: request.id, value });
	runInNewContext(code, {
		document: {
			querySelector: element,
			querySelectorAll: () => [],
			getElementById: id => element(`#${id}`),
			createElement: () => ({ value: '', textContent: '' }),
		},
		window: {
			addEventListener: noOp,
			setTimeout(fn, delay) {
				timers.set(++timerId, { fn, delay });
				return timerId;
			},
			clearTimeout: id => timers.delete(id),
		},
		eda: {
			sys_MessageBus: {
				subscribe(topic, callback) {
					topics.set(topic, callback);
					return { cancel: () => topics.delete(topic) };
				},
				publish(_topic, request) {
					requests.push(request);
					if (request.action === 'ready') {
						reply(request, ready);
					}
				},
			},
		},
		ResizeObserver: class {
			observe() {}
		},
		matchMedia: () => ({ matches: false }),
	});
	return {
		requests,
		reply,
		element,
		update: event => topics.get('ez-ground-vias.v5_5.event')(event),
		fail: (request, error) => topics.get('ez-ground-vias.v5_5.reply')({ id: request.id, error }),
		input(key, value) {
			element(`#${key}`).value = String(value);
			element(`#${key}`).valueAsNumber = value;
			element('#settings').events.get('input')({ target: { id: key } });
		},
		tickPreview() {
			for (const [id, timer] of timers) {
				if (timer.delay === 150) {
					timers.delete(id);
					timer.fn();
				}
			}
		},
	};
}

const settle = () => new Promise(resolve => setImmediate(resolve));

function previewResult(request, token) {
	return { token, path, guidePath: path, net: 'GND', layer: 1, source: 'guide', viasUnchanged: false, settings: request.settings, plan: { placements: [{ x: 0, y: 0 }], skipped: [], removals: [], overhangCount: 0 } };
}

test('empty selection exposes picking and displays project sizing in mil', async () => {
	const about = { name: 'EZ包地线 · 沿线布孔', version: '0.2.2', publisher: 'aloha2' };
	const page = fixture({ rule, about });
	await settle();
	assert.equal(page.element('#about').hidden, false);
	assert.equal(page.element('#about').textContent, 'v0.2.2 · aloha2');
	assert.equal(page.element('#about').title, about.name);
	assert.equal(page.element('#pick').disabled, false);
	assert.equal(page.element('#selection').textContent, '未选地线');
	assert.equal(page.element('#hole').value, '8.0');
	assert.equal(page.element('#diameter').value, '16.0');
	assert.equal(page.element('#pitch').value, '100.0');
	assert.equal(page.element('#clearance').value, '20.0');
	assert.equal(page.element('#apply').disabled, true);
	assert.equal(page.requests.length, 1);
});

test('highlights selection errors and clears the highlight on a valid selection', async () => {
	const message = '请选择同一铜层上已分配网络的导线。';
	const page = fixture({ rule, message });
	await settle();
	const note = page.element('#guide-note');
	assert.equal(note.textContent, message);
	assert.equal(note.hidden, false);
	assert.equal(note.attributes.has('data-attention'), true);
	assert.equal(page.element('#apply').disabled, true);

	page.update({ action: 'selection', selectionId: 1 });
	const forkNote = '导引止于分叉处。可多选线段指定范围。';
	page.reply(page.requests.at(-1), { path, layer: 1, net: 'GND', rule, message: forkNote });
	await settle();
	assert.equal(note.textContent, forkNote);
	assert.equal(note.hidden, false);
	assert.equal(note.attributes.has('data-attention'), false);
});

test('defaults clearance to the PCB rule and keeps a manual override when changing guides', async () => {
	const page = fixture({ rule, clearanceDefault: 0.1524 });
	await settle();
	assert.equal(page.element('#clearance').value, '6.0');
	page.input('clearance', 9.5);
	page.update({ action: 'selection', selectionId: 2 });
	page.reply(page.requests.at(-1), { path, rule, net: 'GND', layer: 1, clearanceDefault: 0.2032 });
	await settle();
	assert.equal(page.element('#clearance').value, '9.5');
	page.tickPreview();
	assert.ok(Math.abs(page.requests.at(-1).settings.clearance - 0.2413) < 1e-9);
});

test('unit changes preserve the preview and rapid edits only enable the newest result', async () => {
	const page = fixture({ drawing: false, path, rule, net: 'GND', layer: 1 });
	await settle();
	page.tickPreview();
	const first = page.requests.at(-1);
	assert.equal(first.action, 'preview');
	assert.equal(first.settings.hole, 0.2032);
	page.input('pitch', 37);
	page.input('pitch', 40.02);
	page.tickPreview();
	assert.equal(page.requests.at(-1), first);
	page.reply(first, previewResult(first, 1));
	await settle();
	assert.equal(page.element('#apply').disabled, true);
	const latest = page.requests.at(-1);
	assert.equal(latest.action, 'preview');
	assert.ok(Math.abs(latest.settings.pitch - 1.016) < 1e-9);
	page.reply(latest, previewResult(latest, 2));
	await settle();
	assert.equal(page.element('#apply').disabled, false);
	const select = page.element('#unit');
	select.value = 'mm';
	select.events.get('change')();
	assert.equal(page.element('#pitch').value, '1.0');
	assert.equal(page.element('#hole').value, '0.2');
	page.element('#apply').events.get('click')();
	assert.equal(page.requests.at(-1).action, 'apply');
	assert.equal(page.requests.at(-1).token, 2);
});

test('a mixed-network selection hides the old preview and clearing it restores the current guide', async () => {
	const page = fixture({ path, rule, net: 'GND', layer: 1 });
	await settle();
	page.tickPreview();
	const first = page.requests.at(-1);
	page.reply(first, previewResult(first, 1));
	await settle();
	assert.equal(page.element('#new-count').textContent, '将放置 1');
	page.input('pitch', 50);
	page.tickPreview();
	const stale = page.requests.at(-1);

	page.update({ action: 'selectionCleared', error: '所选铜线包含多个网络，请选同一网络的导线。' });
	assert.equal(page.element('#selection').textContent, '当前选区不可用');
	assert.equal(page.element('#new-count').textContent, '将放置 —');
	assert.equal(page.element('#apply').disabled, true);
	assert.equal(page.element('#remove-vias').disabled, true);
	page.reply(stale, previewResult(stale, 2));
	await settle();
	assert.equal(page.element('#new-count').textContent, '将放置 —');

	page.update({ action: 'selectionCleared' });
	page.tickPreview();
	const fresh = page.requests.at(-1);
	assert.notEqual(fresh, stale);
	assert.equal(fresh.settings.pitch, 1.27);
	page.reply(fresh, previewResult(fresh, 3));
	await settle();
	assert.match(page.element('#selection').textContent, /^GND/);
	assert.equal(page.element('#guide-note').hidden, true);
	assert.equal(page.element('#apply').disabled, false);
});

test('deleting the guide while a preview is pending clears it and lets a new guide preview immediately', async () => {
	const state = { path, rule, net: 'GND', layer: 1 };
	const page = fixture(state);
	await settle();
	page.tickPreview();
	const obsolete = page.requests.at(-1);
	assert.equal(obsolete.action, 'preview');
	assert.equal(page.element('#pick').disabled, false);
	page.update({ action: 'guideRemoved', message: '原导引已删除，请重新拾取地线。' });
	assert.equal(page.element('#selection').textContent, '未选地线');
	assert.equal(page.element('#apply').disabled, true);
	page.element('#pick').events.get('click')();
	assert.equal(page.requests.at(-1).action, 'pick');
	page.reply(page.requests.at(-1));
	await settle();
	page.update({ action: 'pickFinished', state: { ...state, net: 'AGND' } });
	await settle();
	page.tickPreview();
	const latest = page.requests.at(-1);
	assert.notEqual(latest, obsolete);
	assert.equal(latest.action, 'preview');
	page.reply(latest, { ...previewResult(latest, 2), net: 'AGND' });
	await settle();
	page.reply(obsolete, previewResult(obsolete, 1));
	await settle();
	assert.match(page.element('#selection').textContent, /^AGND/);
	page.element('#apply').events.get('click')();
	assert.equal(page.requests.at(-1).token, 2);
});

test('a missed click exits picking and refreshes the previous guide', async () => {
	const page = fixture({ path, rule, net: 'GND', layer: 1 });
	await settle();
	const pick = page.element('#pick');
	pick.events.get('click')();
	const request = page.requests.at(-1);
	page.update({ action: 'pickFinished', message: '未拾取到可用铜线。' });
	page.reply(request);
	await settle();
	assert.equal(pick.attributes.has('data-picking'), false);
	assert.match(page.element('#selection').textContent, /^GND/);
	assert.match(page.element('#status').textContent, /未拾取到/);
	page.tickPreview();
	assert.equal(page.requests.at(-1).action, 'preview');
	pick.events.get('click')();
	assert.equal(page.requests.at(-1).action, 'pick');
});

test('previews editable line width and the old-via removal count before applying', async () => {
	const page = fixture({ path, rule, net: 'GND', layer: 1 });
	await settle();
	assert.equal(page.element('#width').disabled, false);
	page.input('width', 40);
	page.tickPreview();
	const request = page.requests.at(-1);
	assert.equal(request.action, 'preview');
	assert.ok(Math.abs(request.settings.width - 1.016) < 1e-9);
	const preview = previewResult(request, 1);
	preview.plan.removals.push({ id: 'old', x: 0.5, y: 0, diameter: 0.8 });
	preview.widthChanged = true;
	page.reply(request, preview);
	await settle();
	assert.equal(page.element('#remove-count').textContent, '将移除 1');
	page.element('#apply').events.get('click')();
	assert.equal(page.requests.at(-1).action, 'apply');
});

test('keeps rounded rule diameters and does not interrupt a narrow trace with a warning', async () => {
	const preciseRule = { ...rule, hole: 0.305, diameter: 0.61 };
	const page = fixture({ path, rule: preciseRule, net: 'GND', layer: 1 });
	await settle();
	assert.equal(page.element('#hole').value, '12.0');
	assert.equal(page.element('#diameter').value, '24.0');
	page.tickPreview();
	const request = page.requests.at(-1);
	assert.equal(request.settings.hole, 0.305);
	assert.equal(request.settings.diameter, 0.61);
	const preview = previewResult(request, 1);
	preview.plan.overhangCount = 1;
	page.reply(request, preview);
	await settle();
	assert.equal(page.element('#status').textContent, '');
	assert.equal(page.element('#apply').disabled, false);
});

test('uses the latest path snapshot and recovers an expired preview without another click', async () => {
	const page = fixture({ path, rule, net: 'GND', layer: 1 });
	await settle();
	page.tickPreview();
	const first = page.requests.at(-1);
	const guidePath = { ...path, length: 3, vertices: [{ x: 0, y: 0 }, { x: 3, y: 0 }], segments: [{ start: { x: 0, y: 0 }, end: { x: 3, y: 0 }, width: 0.508 }] };
	page.reply(first, { ...previewResult(first, 1), path: guidePath, guidePath, source: 'new-guide' });
	await settle();
	assert.equal(page.element('#width').value, '20.0');
	assert.equal(page.element('#length').textContent, '路径 118.1 mil');
	page.element('#apply').events.get('click')();
	page.reply(page.requests.at(-1), { status: 'refresh' });
	await settle();
	page.tickPreview();
	const refreshed = page.requests.at(-1);
	assert.equal(refreshed.action, 'preview');
	assert.equal(page.element('#apply').disabled, true);
	page.fail(refreshed, '编辑器响应超时。');
	await settle();
	assert.equal(page.element('#retry-preview').hidden, false);
	page.element('#retry-preview').events.get('click')();
	page.tickPreview();
	assert.notEqual(page.requests.at(-1), refreshed);
	assert.equal(page.requests.at(-1).action, 'preview');
});

test('canvas selection waits for confirmation with a pending width change', async () => {
	const page = fixture({ path, rule, net: 'GND', layer: 1 });
	await settle();
	page.input('width', 35);
	page.update({ action: 'selection', selectionId: 4 });
	assert.equal(page.requests.at(-1).action, 'ready');
	assert.equal(page.element('#apply').disabled, true);
	assert.equal(page.element('#remove-guide').disabled, true);
	assert.equal(page.element('#use-selection').hidden, false);
	page.element('#use-selection').events.get('click')();
	const offered = page.requests.at(-1);
	assert.equal(offered.action, 'useSelection');
	assert.equal(offered.selectionId, 4);
	page.reply(offered, { path, rule, net: 'AGND', layer: 1 });
	await settle();
	page.tickPreview();
	assert.equal(page.requests.at(-1).settings.width, undefined);
	assert.match(page.element('#selection').textContent, /^AGND/);
});

test('matching an already equal diameter allows immediate automatic selection', async () => {
	const precisePath = { ...path, segments: path.segments.map(segment => ({ ...segment, width: 0.61 })) };
	const page = fixture({ path: precisePath, rule: { ...rule, diameter: 0.61 }, net: 'GND', layer: 1 });
	await settle();
	page.element('#match-width').events.get('click')();
	page.update({ action: 'selection', selectionId: 8 });
	assert.equal(page.requests.at(-1).action, 'useSelection');
	assert.equal(page.requests.at(-1).selectionId, 8);
});

test('reverting to the displayed board width adopts a waiting canvas selection', async () => {
	const precisePath = { ...path, segments: path.segments.map(segment => ({ ...segment, width: 0.61 })) };
	const page = fixture({ path: precisePath, rule, net: 'GND', layer: 1 });
	await settle();
	assert.equal(page.element('#width').value, '24.0');
	page.input('width', 35);
	page.update({ action: 'selection', selectionId: 9 });
	assert.equal(page.element('#use-selection').hidden, false);
	page.input('width', 24);
	const offered = page.requests.at(-1);
	assert.equal(offered.action, 'useSelection');
	assert.equal(offered.selectionId, 9);
	page.reply(offered, { path, rule, net: 'AGND', layer: 1 });
	await settle();
	page.tickPreview();
	assert.equal(page.requests.at(-1).settings.width, undefined);
});

test('copper removal is a separate action after holes have been placed', async () => {
	const page = fixture({ path, rule, net: 'GND', layer: 1 });
	await settle();
	page.tickPreview();
	const preview = page.requests.at(-1);
	page.reply(preview, previewResult(preview, 1));
	await settle();
	page.element('#apply').events.get('click')();
	const apply = page.requests.at(-1);
	assert.equal(apply.action, 'apply');
	page.reply(apply, { status: 'applied', count: 1, removed: 0, widthChanged: false, layerChanged: false, layer: 1, path });
	await settle();
	assert.match(page.element('#selection').textContent, /^GND/);
	assert.equal(page.requests.at(-1), apply);
	const remove = page.element('#remove-guide');
	assert.equal(remove.disabled, false);
	remove.events.get('click')();
	const request = page.requests.at(-1);
	assert.equal(request.action, 'removeGuide');
	assert.equal(remove.disabled, true);
	page.reply(request, '已移除 1 段导引铜线。');
	await settle();
	assert.equal(page.element('#selection').textContent, '未选地线');
	assert.equal(remove.disabled, true);
	assert.equal(page.element('#pick').disabled, false);
});

test('one click removes vias and refreshes the current guide for reapplying', async () => {
	const page = fixture({ path, rule, net: 'GND', layer: 1, source: 'guide' });
	await settle();
	page.tickPreview();
	const previous = page.requests.at(-1);
	page.reply(previous, previewResult(previous, 1));
	await settle();
	const remove = page.element('#remove-vias');
	assert.equal(remove.disabled, false);
	remove.events.get('click')();
	const deletion = page.requests.at(-1);
	assert.equal(deletion.action, 'removeVias');
	assert.equal(deletion.source, 'guide');
	assert.equal(remove.disabled, true);
	page.reply(deletion, 1);
	await settle();
	assert.match(page.element('#status').textContent, /已移除 1 颗过孔/);
	assert.match(page.element('#selection').textContent, /^GND/);
	page.tickPreview();
	const refreshed = page.requests.at(-1);
	assert.equal(refreshed.action, 'preview');
	assert.equal(page.element('#apply').disabled, true);
	page.update({ action: 'selectionCleared' });
	page.reply(refreshed, previewResult(refreshed, 2));
	await settle();
	assert.equal(page.element('#apply').disabled, false);
	assert.match(page.element('#status').textContent, /已移除 1 颗过孔.*Ctrl\+Z/);
	remove.events.get('click')();
	page.reply(page.requests.at(-1), 0);
	await settle();
	assert.equal(page.element('#status').textContent, '沿线没有可移除的过孔。');
	page.element('#apply').events.get('click')();
	assert.equal(page.requests.at(-1).action, 'apply');
	assert.equal(page.requests.at(-1).token, 2);
});

test('matching the width copies the exact diameter and copper layer changes wait for Apply', async () => {
	const preciseRule = { ...rule, diameter: 0.6096 + 0.0004 };
	const layers = [{ id: 1, name: '顶层' }, { id: 2, name: '底层' }];
	const page = fixture({ path, net: 'GND', layer: 1, layers, rule: preciseRule });
	await settle();
	assert.equal(page.element('#trace-layer').value, '1');
	assert.equal(page.element('#match-width').disabled, false);
	page.element('#match-width').events.get('click')();
	assert.equal(page.element('#width').value, page.element('#diameter').value);
	page.element('#trace-layer').value = '2';
	page.element('#trace-layer').events.get('change')();
	page.tickPreview();
	const request = page.requests.at(-1);
	assert.equal(request.action, 'preview');
	assert.equal(request.settings.width, preciseRule.diameter);
	assert.equal(request.settings.layer, 2);
	const result = { ...previewResult(request, 42), layer: 1, layerChanged: true };
	page.reply(request, result);
	await settle();
	assert.match(page.element('#selection').textContent, /顶层/);
	page.element('#apply').events.get('click')();
	page.reply(page.requests.at(-1), { status: 'applied', count: 1, removed: 0, widthChanged: true, layerChanged: true, layer: 2, path });
	await settle();
	assert.match(page.element('#selection').textContent, /底层/);
	assert.equal(page.element('#trace-layer').value, '2');
});

test('previews again on the current guide and shows one count per skipped reason', async () => {
	const page = fixture({ path, net: 'GND', layer: 1, rule });
	await settle();
	page.tickPreview();
	const first = page.requests.at(-1);
	const result = previewResult(first, 1);
	result.plan.skipped = [
		{ x: 0, y: 0, along: 0, reason: '候选孔间距太小' },
		{ x: 1, y: 0, along: 1, reason: '候选孔间距太小' },
		{ x: 2, y: 0, along: 2, reason: '已有过孔' },
	];
	page.reply(first, result);
	await settle();
	assert.deepEqual(Array.from(page.element('#issues').children, child => child.textContent), ['候选孔间距太小 · 2 处', '已有过孔 · 1 处']);
	page.element('#apply').events.get('click')();
	page.reply(page.requests.at(-1), { status: 'applied', count: 1, removed: 0, widthChanged: false, layerChanged: false, layer: 1, path });
	await settle();
	page.input('pitch', 150);
	page.tickPreview();
	assert.equal(page.requests.at(-1).action, 'preview');
	assert.equal(page.requests.at(-1).settings.pitch, 3.81);
	assert.match(page.element('#selection').textContent, /GND/);
});

test('reopening restores valid unsubmitted settings and a fresh project uses its own rules', async () => {
	const state = { projectId: 'alpha', path, net: 'GND', layer: 1, layers: [{ id: 1 }, { id: 2 }], rule, clearanceDefault: 0.1524 };
	const first = fixture(state);
	await settle();
	first.input('pitch', 70);
	first.input('hole', 10);
	first.input('diameter', 18);
	first.input('clearance', 0);
	first.input('width', 20);
	for (const [selector, value] of [['#trace-layer', '2'], ['#unit', 'mm']]) {
		const control = first.element(selector);
		control.value = value;
		control.events.get('change')();
	}
	first.input('pitch', Number.NaN);
	first.input('diameter', 0.1);
	const saved = first.requests.filter(request => request.action === 'savePreferences').at(-1);
	assert.equal(saved.projectId, 'alpha');
	assert.equal(first.requests.some(request => request.action === 'apply'), false);
	const reopened = fixture({ ...state, preferences: saved.preferences });
	await settle();
	reopened.tickPreview();
	const settings = reopened.requests.at(-1).settings;
	assert.equal(settings.pitch, 70 * 0.0254);
	assert.equal(settings.hole, 10 * 0.0254);
	assert.equal(settings.diameter, 18 * 0.0254);
	assert.equal(settings.clearance, 0);
	assert.equal(reopened.element('#width').value, '0.5');
	assert.equal(reopened.element('#trace-layer').value, '2');
	assert.equal(reopened.element('#unit').value, 'mm');
	const fresh = fixture({ ...state, projectId: 'beta' });
	await settle();
	assert.equal(fresh.element('#pitch').value, '100.0');
	assert.equal(fresh.element('#clearance').value, '6.0');
	assert.equal(fresh.element('#diameter').value, '16.0');
});
