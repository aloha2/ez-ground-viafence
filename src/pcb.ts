import type { BoardSelection, ViaHost } from './commands.ts';
import type { Path, Point, Segment } from './path.ts';
import type { ExistingVia, LayoutConstraints, Obstacle, ViaSettings } from './via-layout.ts';
import type { ViaRule } from './via-rules.ts';
import { coordinateTolerance, coversSegment, distance, distanceToSegment, orderPath, traceGuide } from './path.ts';
import { partitionGuideVias } from './via-layout.ts';
import { mmPerMil, resolveViaClearance, resolveViaRule } from './via-rules.ts';

export interface GroundGuide {
	ids: Array<string>;
	net: string;
	layer: TPCB_LayersOfCopper;
	path: Path;
	source: string;
	widthLocked: boolean;
}

export interface PcbPage {
	projectId?: string;
	id: string;
	tabId?: string;
}

export class InvalidGroundGuideError extends Error {
	constructor() {
		super('原导引已变化，请重新选中导线。');
	}
}

export class GroundGuideChangedError extends Error {
	constructor() {
		super('导线已变化，请核对更新后的范围，再移除。');
	}
}

function mmPoint(x: number, y: number): Point {
	return { x: x * mmPerMil, y: y * mmPerMil };
}

function readVia(via: IPCB_PrimitiveVia, net: string): ExistingVia {
	return {
		...mmPoint(via.getState_X(), via.getState_Y()),
		id: via.getState_PrimitiveId(),
		diameter: via.getState_Diameter() * mmPerMil,
		hole: via.getState_HoleDiameter() * mmPerMil,
		sameNet: via.getState_Net() === net,
		replaceable: via.getState_ViaType() === EPCB_PrimitiveViaType.VIA && !via.getState_PrimitiveLock(),
	};
}

function lineSegment(line: IPCB_PrimitiveLine): Segment {
	return { start: mmPoint(line.getState_StartX(), line.getState_StartY()), end: mmPoint(line.getState_EndX(), line.getState_EndY()), width: line.getState_LineWidth() * mmPerMil };
}

function isCopper(layer: number): layer is TPCB_LayersOfCopper {
	return layer === EPCB_LayerId.TOP || layer === EPCB_LayerId.BOTTOM || (layer >= EPCB_LayerId.INNER_1 && layer <= EPCB_LayerId.INNER_30);
}

export async function currentPcbPage(): Promise<PcbPage> {
	const document = await eda.dmt_SelectControl.getCurrentDocumentInfo();
	if (document?.documentType === EDMT_EditorDocumentType.PCB && document.uuid) {
		return { id: document.uuid, tabId: document.tabId, projectId: document.parentProjectUuid };
	}
	if (!document) {
		const board = await eda.dmt_Pcb.getCurrentPcbInfo();
		if (board?.uuid) {
			return { id: board.uuid };
		}
	}
	throw new Error('请先打开要处理的 PCB 图页。');
}

export async function currentPcbId(): Promise<string> {
	return (await currentPcbPage()).id;
}

export async function assertPcb(id: string): Promise<void> {
	if (await currentPcbId() !== id) {
		throw new Error('当前 PCB 已切换，请回到原 PCB 或重新打开布孔窗口。');
	}
}

function padShapeRadius(shape: TPCB_PrimitivePadShape): number | undefined {
	const [kind, width, height] = shape;
	if (typeof width !== 'number' || typeof height !== 'number' || !Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
		return undefined;
	}
	if (kind === EPCB_PrimitivePadShapeType.REGULAR_POLYGON) {
		return width * mmPerMil / 2;
	}
	const diameter = kind === EPCB_PrimitivePadShapeType.RECTANGLE ? Math.hypot(width, height) : Math.max(width, height);
	return diameter * mmPerMil / 2;
}

function isPolygonError(error: unknown): boolean {
	return /多边形|polygon/i.test(error instanceof Error ? error.message : String(error));
}

async function boundedObstacle(id: string, reason: string): Promise<Obstacle> {
	const bounds = await eda.pcb_Primitive?.getPrimitivesBBox?.([id]).catch(() => undefined);
	if (!bounds || ![bounds.minX, bounds.maxX, bounds.minY, bounds.maxY].every(Number.isFinite) || bounds.maxX <= bounds.minX || bounds.maxY <= bounds.minY) {
		throw new Error('无法确认焊盘轮廓，已暂停布孔。');
	}
	const center = mmPoint((bounds.minX + bounds.maxX) / 2, (bounds.minY + bounds.maxY) / 2);
	const boundRadius = Math.hypot(bounds.maxX - bounds.minX, bounds.maxY - bounds.minY) * mmPerMil / 2;
	return { start: center, end: center, radius: boundRadius, pad: true, reason };
}

async function padObstacles(pad: IPCB_PrimitivePad, net: string): Promise<Array<Obstacle>> {
	const position = mmPoint(pad.getState_X(), pad.getState_Y());
	const result: Array<Obstacle> = [];
	const layer = pad.getState_Layer();
	if (isCopper(layer) || layer === EPCB_LayerId.MULTI) {
		const padNet = pad.getState_Net();
		const reason = padNet === net ? '同网焊盘' : padNet ? '异网焊盘' : '无网焊盘';
		let radii: Array<number | undefined>;
		try {
			const base = pad.getState_Pad();
			const shapes = pad.getState_SpecialPad?.()?.map(([, , shape]) => shape) ?? [];
			if (base) {
				shapes.push(base);
			}
			radii = shapes.map(padShapeRadius);
		}
		catch (error) {
			if (!isPolygonError(error))
				throw error;
			radii = [];
		}
		const radius = Math.max(0, ...radii.map(value => value ?? 0));
		if (radius) {
			result.push({ start: position, end: position, radius, pad: true, reason });
		}
		if (!radius || radii.includes(undefined)) {
			result.push(await boundedObstacle(pad.getState_PrimitiveId(), reason));
		}
	}
	const hole = pad.getState_Hole();
	if (hole) {
		const diameter = Math.max(hole[1], hole[2] ?? 0);
		const offset = Math.hypot(pad.getState_HoleOffsetX() ?? 0, pad.getState_HoleOffsetY() ?? 0);
		if (diameter > 0) {
			result.push({ start: position, end: position, radius: (diameter / 2 + offset) * mmPerMil, pad: true, reason: '焊盘钻孔' });
		}
	}
	return result;
}

function arcObstacles(arc: IPCB_PrimitiveArc): Array<Obstacle> {
	const start = mmPoint(arc.getState_StartX(), arc.getState_StartY());
	const end = mmPoint(arc.getState_EndX(), arc.getState_EndY());
	const width = arc.getState_LineWidth() * mmPerMil;
	const sweep = arc.getState_ArcAngle() * Math.PI / 180;
	if (!Number.isFinite(sweep) || Math.abs(sweep) >= 2 * Math.PI) {
		return [];
	}
	if (Math.abs(sweep) < 1e-5) {
		return [{ start, end, radius: width / 2, reason: '异网导线' }];
	}
	const turn = 1 / (2 * Math.tan(sweep / 2));
	const center = { x: (start.x + end.x) / 2 - (end.y - start.y) * turn, y: (start.y + end.y) / 2 + (end.x - start.x) * turn };
	const radius = Math.hypot(start.x - center.x, start.y - center.y);
	const from = Math.atan2(start.y - center.y, start.x - center.x);
	const count = Math.max(1, Math.ceil(Math.abs(sweep) / (Math.PI / 24)));
	const padding = radius * (1 - Math.cos(Math.abs(sweep) / (2 * count)));
	const obstacles: Array<Obstacle> = [];
	let previous = start;
	for (let i = 1; i <= count; i++) {
		const at = from + sweep * i / count;
		const p = i === count ? end : { x: center.x + Math.cos(at) * radius, y: center.y + Math.sin(at) * radius };
		obstacles.push({ start: previous, end: p, radius: width / 2 + padding, reason: '异网导线' });
		previous = p;
	}
	return obstacles;
}

async function readObstacles(segments: Array<Segment>, net: string, settings: ViaSettings): Promise<LayoutConstraints> {
	const points = segments.flatMap(segment => [segment.start, segment.end]);
	const margin = settings.diameter / 2 + settings.clearance;
	const obstacles: Array<Obstacle> = [];
	const [nearby, allVias, independentPads] = await Promise.all([
		eda.pcb_Document.getPrimitivesInRegion(
			(Math.min(...points.map(p => p.x)) - margin) / mmPerMil,
			(Math.max(...points.map(p => p.x)) + margin) / mmPerMil,
			(Math.max(...points.map(p => p.y)) + margin) / mmPerMil,
			(Math.min(...points.map(p => p.y)) - margin) / mmPerMil,
			false,
		).catch(async (error: unknown) => {
			if (!isPolygonError(error))
				throw error;
			// Some hosts decode unrelated polygons before returning region hits.
			const [lines, arcs, components] = await Promise.all([
				eda.pcb_PrimitiveLine.getAll(),
				eda.pcb_PrimitiveArc.getAll(),
				eda.pcb_PrimitiveComponent.getAll(),
			]);
			return [...lines, ...arcs, ...components] as Array<IPCB_Primitive>;
		}),
		eda.pcb_PrimitiveVia.getAll(),
		eda.pcb_PrimitivePad.getAll().catch(async (error: unknown) => {
			if (!isPolygonError(error))
				throw error;
			const ids = await eda.pcb_PrimitivePad.getAllPrimitiveId();
			const pads = await Promise.all(ids.map(async (id) => {
				try {
					return await eda.pcb_PrimitivePad.get(id);
				}
				catch (error) {
					if (!isPolygonError(error))
						throw error;
					obstacles.push(await boundedObstacle(id, '焊盘'));
				}
			}));
			return pads.filter(pad => pad !== undefined);
		}),
	]);
	const pads = new Map(independentPads.map(pad => [pad.getState_PrimitiveId(), pad]));
	const componentIds: Array<string> = [];
	for (const primitive of nearby) {
		switch (primitive.getState_PrimitiveType()) {
			case EPCB_PrimitiveType.PAD:
			case EPCB_PrimitiveType.COMPONENT_PAD:
				pads.set(primitive.getState_PrimitiveId(), primitive as IPCB_PrimitivePad);
				break;
			case EPCB_PrimitiveType.COMPONENT:
				componentIds.push(primitive.getState_PrimitiveId());
				break;
			case EPCB_PrimitiveType.LINE: {
				const line = primitive as IPCB_PrimitiveLine;
				if (isCopper(line.getState_Layer()) && line.getState_Net() !== net) {
					const segment = lineSegment(line);
					obstacles.push({ start: segment.start, end: segment.end, radius: segment.width / 2, reason: '异网导线' });
				}
				break;
			}
			case EPCB_PrimitiveType.ARC: {
				const arc = primitive as IPCB_PrimitiveArc;
				if (isCopper(arc.getState_Layer()) && arc.getState_Net() !== net) {
					obstacles.push(...arcObstacles(arc));
				}
				break;
			}
		}
	}
	const componentPads = await Promise.all([...new Set(componentIds)].map(id => eda.pcb_PrimitiveComponent.getAllPinsByPrimitiveId(id).catch(async (error: unknown) => {
		if (!isPolygonError(error))
			throw error;
		obstacles.push(await boundedObstacle(id, '元件焊盘'));
		return [];
	})));
	for (const pad of componentPads.flatMap(group => group ?? [])) {
		pads.set(pad.getState_PrimitiveId(), pad);
	}
	const padConstraints = await Promise.all([...pads.values()].map(pad => padObstacles(pad, net)));
	obstacles.push(...padConstraints.flat());
	const vias = allVias.map(via => readVia(via, net));
	return { vias, obstacles };
}

export async function readGroundGuide(boardId: string, ids?: Array<string>): Promise<GroundGuide> {
	await assertPcb(boardId);
	const primitives = ids ? await eda.pcb_PrimitiveLine.get(ids) : await eda.pcb_SelectControl.getAllSelectedPrimitives();
	if (ids && primitives.length !== ids.length) {
		throw new Error('选区已变化，请重新选中导线。');
	}
	await assertPcb(boardId);
	return groundGuideFromLines(selectedLines(primitives));
}

function selectedLines(primitives: Array<IPCB_Primitive>): Array<IPCB_PrimitiveLine> {
	if (primitives.some(primitive => primitive.getState_PrimitiveType() === EPCB_PrimitiveType.ARC || primitive.getState_PrimitiveType() === EPCB_PrimitiveType.POLYLINE)) {
		throw new Error('请选择由直线段组成的铜线。');
	}
	return primitives.filter((primitive): primitive is IPCB_PrimitiveLine => primitive.getState_PrimitiveType() === EPCB_PrimitiveType.LINE);
}

function groundGuideFromLines(lines: Array<IPCB_PrimitiveLine>): GroundGuide {
	if (!lines.length) {
		throw new Error('请先选中一段或多段连续的铜线。');
	}
	const net = lines[0].getState_Net();
	const layer = lines[0].getState_Layer();
	if (lines.some(line => line.getState_Net() !== net)) {
		throw new Error('所选铜线包含不同网络，请选择同一网络的铜线。');
	}
	if (!net || !isCopper(layer) || lines.some(line => line.getState_Layer() !== layer)) {
		throw new Error('请选择同一铜层上已分配网络的铜线。');
	}
	const inputs = lines.map(line => ({ id: line.getState_PrimitiveId(), ...lineSegment(line) })).sort((a, b) => a.id.localeCompare(b.id));
	const path = orderPath(inputs);
	const widthLocked = lines.some(line => line.getState_PrimitiveLock());
	return { ids: inputs.map(line => line.id), net, layer, path, widthLocked, source: JSON.stringify({ net, layer, inputs, widthLocked }) };
}

function assignedCopperLines(lines: Array<IPCB_PrimitiveLine>): Array<IPCB_PrimitiveLine> {
	return lines.filter(line => isCopper(line.getState_Layer()) && Boolean(line.getState_Net()));
}

export function captureCanvasPoint(): Promise<Point | undefined> {
	return eda.pcb_SelectControl.getCurrentMousePosition?.().catch(() => undefined) ?? Promise.resolve(undefined);
}

async function readCursorAnchor(lines: Array<IPCB_PrimitiveLine>, position: Point | undefined, explicit: boolean): Promise<{ id?: string; description: string; missed?: boolean }> {
	const hit = position && await eda.pcb_Document.getPrimitiveAtPoint?.(position.x, position.y).catch(() => undefined);
	if (!position || !hit) {
		return { description: '未读取到单击位置的图元', missed: true };
	}
	const type = hit.getState_PrimitiveType();
	if (type === EPCB_PrimitiveType.LINE) {
		const wire = hit as IPCB_PrimitiveLine;
		const cursor = mmPoint(position.x, position.y);
		const contains = (line: IPCB_PrimitiveLine) => {
			const segment = lineSegment(line);
			return distanceToSegment(cursor, segment.start, segment.end) <= segment.width / 2 + coordinateTolerance;
		};
		if (isCopper(wire.getState_Layer()) && wire.getState_Net() && contains(wire)) {
			const id = wire.getState_PrimitiveId();
			if (explicit || lines.some(line => line.getState_PrimitiveId() === id)) {
				return { id, description: '' };
			}
			// A split/recreated line may have a new ID. Require the same net, layer and hit location.
			const matches = lines.filter(line => line.getState_Net() === wire.getState_Net() && line.getState_Layer() === wire.getState_Layer() && contains(line));
			if (matches.length === 1) {
				return { id: matches[0].getState_PrimitiveId(), description: '' };
			}
		}
		return { description: '请在目标导线上单击' };
	}
	if (type !== EPCB_PrimitiveType.PAD && type !== EPCB_PrimitiveType.COMPONENT_PAD) {
		return { description: '光标下未命中导线或焊盘' };
	}
	const pad = hit as IPCB_PrimitivePad;
	const contacts = type === EPCB_PrimitiveType.COMPONENT_PAD
		? await (hit as IPCB_PrimitiveComponentPad).getConnectedPrimitives?.(false).catch(() => undefined)
		: undefined;
	const contactIds = new Set(contacts?.map(primitive => primitive.getState_PrimitiveId()));
	const net = pad.getState_Net();
	const layer = pad.getState_Layer();
	const center = mmPoint(pad.getState_X(), pad.getState_Y());
	const cursor = mmPoint(position.x, position.y);
	const candidates = new Map(lines.map(line => [line.getState_PrimitiveId(), line]));
	if (explicit) {
		for (const contact of contacts ?? []) {
			if (contact.getState_PrimitiveType() === EPCB_PrimitiveType.LINE) {
				candidates.set(contact.getState_PrimitiveId(), contact as IPCB_PrimitiveLine);
			}
		}
	}
	const attached = [...candidates.values()].filter((line) => {
		if (line.getState_Net() !== net || (layer !== EPCB_LayerId.MULTI && line.getState_Layer() !== layer)) {
			return false;
		}
		const { start, end, width } = lineSegment(line);
		return contactIds.has(line.getState_PrimitiveId())
			|| Math.min(distanceToSegment(center, start, end), distanceToSegment(cursor, start, end)) <= width / 2 + coordinateTolerance;
	});
	const description = `命中 ${net || '无网络'} 焊盘，未确定唯一相连走线`;
	const first = attached[0];
	if (!first || attached.some(line => line.getState_Layer() !== first.getState_Layer())) {
		return { description };
	}
	const id = first.getState_PrimitiveId();
	if (attached.length > 1) {
		const segments = attached.map(line => ({ id: line.getState_PrimitiveId(), ...lineSegment(line) }));
		const { ids, fork } = traceGuide(segments, id);
		if (fork || ids.length !== segments.length) {
			return { description };
		}
	}
	return { id, description };
}

type CanvasGuideMode = 'selection' | 'click' | 'pick' | 'pickAtCursor';

export async function readCanvasGuide(boardId: string, clicked: Array<string> = [], mode: CanvasGuideMode = 'selection', point?: Promise<Point | undefined>): Promise<{ guide: GroundGuide; fork: boolean } | undefined> {
	const atClick = point ?? (mode === 'click' || mode === 'pickAtCursor' ? captureCanvasPoint() : undefined);
	await assertPcb(boardId);
	const pickClicked = mode === 'pick' || mode === 'pickAtCursor';
	let activeIds: Set<string> | undefined;
	let selected: Array<IPCB_PrimitiveLine> = [];
	if (!pickClicked) {
		const control = eda.pcb_SelectControl;
		const [primitives, ids] = await Promise.all([
			control.getAllSelectedPrimitives().catch((error: unknown) => {
				if (!isPolygonError(error))
					throw error;
				return undefined;
			}),
			control.getAllSelectedPrimitives_PrimitiveId?.().catch(() => undefined),
		]);
		const confirmedIds = Array.isArray(ids) ? new Set(ids) : undefined;
		activeIds = confirmedIds;
		if (!primitives && !confirmedIds)
			throw new Error('请用「拾取地线」单击一段目标铜线。');
		const active = confirmedIds ? (primitives ?? []).filter(primitive => confirmedIds.has(primitive.getState_PrimitiveId())) : primitives ?? [];
		selected = selectedLines(active);
		if (activeIds && active.length < activeIds.size) {
			const known = new Set(active.map(primitive => primitive.getState_PrimitiveId()));
			const missing = [...activeIds].filter(id => !known.has(id));
			const refreshed = primitives ? await eda.pcb_PrimitiveLine.get(missing) : (await eda.pcb_PrimitiveLine.getAll()).filter(line => confirmedIds!.has(line.getState_PrimitiveId()));
			selected.push(...selectedLines(refreshed));
		}
	}
	const hitIds = new Set(activeIds ? clicked.filter(id => activeIds.has(id)) : clicked);
	const selectedCopper = assignedCopperLines(selected);
	if (mode === 'click' && new Set(selectedCopper.map(line => line.getState_Net())).size > 1) {
		const anchor = await readCursorAnchor(selectedCopper, await atClick, false);
		if (anchor.id) {
			return readCanvasGuide(boardId, [anchor.id], 'pick');
		}
	}
	const selectedHits = selectedCopper.filter(line => hitIds.has(line.getState_PrimitiveId()));
	let lines = selectedCopper;
	if (hitIds.size && !selectedHits.length) {
		const request = eda.pcb_PrimitiveLine.get([...hitIds]);
		const hits = mode === 'pickAtCursor' ? await request.catch(() => []) : await request;
		if (hits.length !== hitIds.size && mode !== 'pickAtCursor') {
			throw new Error('选区已变化，请重新选中导线。');
		}
		lines = assignedCopperLines(hits);
	}
	else if (selectedHits.length && new Set(selectedCopper.map(line => line.getState_Net())).size > 1) {
		// The selection API may still include lines from before this canvas click.
		lines = selectedHits;
	}
	if (!lines.length && mode !== 'pickAtCursor') {
		if (selected.length || hitIds.size) {
			throw new Error('请选择已分配网络的铜线。');
		}
		return undefined;
	}
	const nets = [...new Set(lines.map(line => line.getState_Net()))].sort();
	if (mode === 'pickAtCursor') {
		const anchor = await readCursorAnchor(lines, await atClick, true);
		if (anchor.id) {
			return readCanvasGuide(boardId, [anchor.id], 'pick');
		}
		if (!lines.length || (nets.length === 1 && !anchor.missed)) {
			throw new Error(anchor.description);
		}
	}
	if (nets.length > 1) {
		throw new Error('请用「拾取地线」单击一段目标铜线。');
	}
	const net = lines[0].getState_Net();
	const layer = lines[0].getState_Layer();
	if (lines.some(line => line.getState_Layer() !== layer)) {
		throw new Error('请选择同一铜层上的导线。');
	}
	const ids = lines.map(line => line.getState_PrimitiveId());
	const copper = (await eda.pcb_PrimitiveLine.getAll(net, layer)).filter(line => line.getState_Net() === net && line.getState_Layer() === layer);
	await assertPcb(boardId);
	const chosen = new Set(ids);
	const live = copper.filter(line => chosen.has(line.getState_PrimitiveId()));
	if (live.length !== ids.length) {
		try {
			return { guide: matchGroundGuide(copper, groundGuideFromLines(lines).path), fork: false };
		}
		catch {
			throw new Error('选区已变化，请重新选中导线。');
		}
	}
	if (ids.length > 1) {
		return { guide: groundGuideFromLines(live), fork: false };
	}
	const inputs = copper.map(line => ({
		id: line.getState_PrimitiveId(),
		...lineSegment(line),
	}));
	const traced = traceGuide(inputs, ids[0]);
	const tracedIds = new Set(traced.ids);
	return { guide: groundGuideFromLines(copper.filter(line => tracedIds.has(line.getState_PrimitiveId()))), fork: traced.fork };
}

export async function readCopperLayers(boardId: string) {
	await assertPcb(boardId);
	const [rawLayers, language] = await Promise.all([
		eda.pcb_Layer.getAllLayers(),
		eda.sys_I18n?.getCurrentLanguage().catch(() => undefined),
	]);
	await assertPcb(boardId);
	return rawLayers.filter(isRoutingLayer).map(layer => ({ id: layer.id, name: displayCopperLayer(layer.id, layer.name, language), locked: layer.locked }));
}

function isRoutingLayer(layer: IPCB_LayerItem): boolean {
	return isCopper(layer.id) && layer.type === EPCB_LayerType.SIGNAL && layer.layerStatus !== EPCB_LayerStatus.NOT_USED;
}

function displayCopperLayer(id: number, name: string, language = 'zh-Hans'): string {
	if (!language.startsWith('zh')) {
		return name;
	}
	const traditional = /Hant|TW|HK/i.test(language);
	if (id === EPCB_LayerId.TOP && /^top layer$/i.test(name)) {
		return traditional ? '頂層' : '顶层';
	}
	if (id === EPCB_LayerId.BOTTOM && /^bottom layer$/i.test(name)) {
		return traditional ? '底層' : '底层';
	}
	const inner = id - EPCB_LayerId.INNER_1 + 1;
	if (inner > 0 && new RegExp(`^inner(?: layer)?\\s*${inner}$`, 'i').test(name)) {
		return `${traditional ? '內層' : '内层'}${inner}`;
	}
	return name;
}

export async function readViaDefaults(boardId: string, net: string): Promise<{ rule?: ViaRule; clearanceDefault?: number }> {
	try {
		await assertPcb(boardId);
		const [config, netRules, netClasses] = await Promise.all([
			eda.pcb_Drc.getCurrentRuleConfiguration(),
			eda.pcb_Drc.getNetRules().catch(() => []),
			eda.pcb_Drc.getAllNetClasses().catch(() => []),
		]);
		await assertPcb(boardId);
		return {
			rule: resolveViaRule(config, netRules ?? [], netClasses ?? [], net),
			clearanceDefault: resolveViaClearance(config),
		};
	}
	catch {
		return {};
	}
}

export async function readGroundSelection(boardId: string, settings: ViaSettings, ids?: Array<string>): Promise<BoardSelection> {
	return readSelectionObstacles(boardId, settings, await readGroundGuide(boardId, ids));
}

export async function readPinnedGuide(boardId: string, guide: GroundGuide): Promise<GroundGuide> {
	await assertPcb(boardId);
	const ids = new Set(guide.ids);
	const copper = await eda.pcb_PrimitiveLine.getAll(guide.net);
	const lines = copper.filter(line => ids.has(line.getState_PrimitiveId()));
	await assertPcb(boardId);
	if (lines.length === ids.size) {
		try {
			const current = groundGuideFromLines(lines);
			if (current.source === guide.source || sameGuidePath(current.path, guide.path)) {
				return current;
			}
		}
		catch {
			// The original IDs may now describe only part of the route.
		}
	}
	return matchGroundGuide(copper.filter(line => line.getState_Layer() === guide.layer), guide.path);
}

export async function recoverGroundGuide(boardId: string, net: string, layer: number, path: Path): Promise<GroundGuide> {
	await assertPcb(boardId);
	if (!isCopper(layer)) {
		throw new InvalidGroundGuideError();
	}
	const lines = await eda.pcb_PrimitiveLine.getAll(net, layer);
	await assertPcb(boardId);
	return matchGroundGuide(lines, path);
}

function sameGuidePath(a: Path, b: Path): boolean {
	return a.closed === b.closed && a.segments.every(segment => coversSegment(segment, b.segments))
		&& b.segments.every(segment => coversSegment(segment, a.segments));
}

function matchGroundGuide(lines: Array<IPCB_PrimitiveLine>, path: Path): GroundGuide {
	const matches = lines.map(line => ({ line, segment: lineSegment(line) })).filter(({ segment }) => (
		distance(segment.start, segment.end) > coordinateTolerance && coversSegment(segment, path.segments)
	));
	const segments = matches.map(({ segment }) => segment);
	const totalLength = segments.reduce((sum, segment) => sum + distance(segment.start, segment.end), 0);
	if (Math.abs(totalLength - path.length) > coordinateTolerance * (segments.length + path.segments.length)
		|| !path.segments.every(segment => coversSegment(segment, segments))) {
		throw new InvalidGroundGuideError();
	}
	try {
		return groundGuideFromLines(matches.map(({ line }) => line));
	}
	catch {
		throw new InvalidGroundGuideError();
	}
}

export async function removeGroundGuide(boardId: string, guide: GroundGuide, source: string): Promise<number> {
	const live = await readPinnedGuide(boardId, guide);
	if (live.source !== source) {
		throw new GroundGuideChangedError();
	}
	const layer = (await eda.pcb_Layer.getAllLayers()).find(layer => layer.id === live.layer);
	if (live.widthLocked || layer?.locked) {
		throw new Error('导引铜线或所在铜层已锁定，请解锁后再移除。');
	}
	await assertPcb(boardId);
	const { groupId } = await eda.pcb_Document.beginCommandGroup('EZ包地线：移除导引铜线');
	if (!groupId) {
		throw new Error('EDA 未返回命令组。');
	}
	try {
		await assertPcb(boardId);
		if (!await eda.pcb_PrimitiveLine.delete(live.ids)) {
			throw new Error('EDA 未能移除导引铜线。');
		}
		const remaining = await eda.pcb_PrimitiveLine.getAll(live.net, live.layer);
		const ids = new Set(live.ids);
		if (remaining.some(line => ids.has(line.getState_PrimitiveId()))) {
			throw new Error('EDA 未能移除全部导引铜线。');
		}
		await assertPcb(boardId);
		if (!await eda.pcb_Document.commitCommandGroup(groupId)) {
			throw new Error('EDA 未能提交导引铜线移除操作。');
		}
		return live.ids.length;
	}
	catch (cause) {
		try {
			if (!await eda.pcb_Document.rollbackCommandGroup(groupId)) {
				throw new Error('EDA 返回失败。');
			}
		}
		catch (error) {
			throw new AggregateError([cause, error], '移除操作回滚失败，请在原 PCB 检查导引铜线。');
		}
		throw cause;
	}
}

export async function removeAlongVias(boardId: string, guide: GroundGuide, source: string): Promise<number> {
	const live = await readPinnedGuide(boardId, guide);
	if (live.source !== source) {
		throw new GroundGuideChangedError();
	}
	const vias = (await eda.pcb_PrimitiveVia.getAll()).map(via => readVia(via, live.net));
	await assertPcb(boardId);
	const { removals } = partitionGuideVias(live.path, vias);
	if (!removals.length) {
		return 0;
	}
	const ids = new Set(removals.map(via => via.id));
	const { groupId } = await eda.pcb_Document.beginCommandGroup('EZ包地线：移除沿线过孔');
	if (!groupId) {
		throw new Error('EDA 未返回命令组。');
	}
	const host = pcbViaHost(boardId);
	try {
		await host.remove(boardId, [...ids]);
		await assertPcb(boardId);
		const remaining = await eda.pcb_PrimitiveVia.getAll();
		if (remaining.some(via => ids.has(via.getState_PrimitiveId()))) {
			throw new Error('EDA 未能移除全部过孔。');
		}
		if (!await host.commit(groupId, boardId)) {
			throw new Error('EDA 未能提交过孔移除操作。');
		}
		return ids.size;
	}
	catch (cause) {
		try {
			if (!await host.rollback(groupId)) {
				throw new Error('EDA 返回失败。');
			}
		}
		catch (error) {
			throw new AggregateError([cause, error], '移除操作回滚失败，请在原 PCB 检查过孔。');
		}
		throw cause;
	}
}

async function readSelectionObstacles(boardId: string, settings: ViaSettings, { path, net, layer, source, ids, widthLocked }: GroundGuide): Promise<BoardSelection> {
	if (settings.width !== undefined || settings.layer !== undefined) {
		const layers = await eda.pcb_Layer.getAllLayers();
		widthLocked ||= Boolean(layers.find(item => item.id === layer)?.locked);
		if (settings.layer !== undefined && settings.layer !== layer) {
			const target = layers.find(item => item.id === settings.layer && isRoutingLayer(item));
			if (!target || target.locked) {
				throw new Error('目标板层须为已启用、可布线且未锁定的铜层。');
			}
		}
	}
	await assertPcb(boardId);
	const constraints = await readObstacles(path.segments, net, settings);
	await assertPcb(boardId);
	return { boardId, net, layer, path, constraints, source, lineIds: ids, widthLocked };
}

export function pcbViaHost(boardId: string, currentGuide?: () => GroundGuide): ViaHost {
	return {
		read: async settings => currentGuide
			? readSelectionObstacles(boardId, settings, await readPinnedGuide(boardId, currentGuide()))
			: readGroundSelection(boardId, settings),
		begin: async (id) => {
			await assertPcb(id);
			return (await eda.pcb_Document.beginCommandGroup('EZ包地线：沿地线布孔')).groupId;
		},
		changeTrace: async (id, lines, { width, layer }) => {
			const property: { lineWidth?: number; layer?: TPCB_LayersOfCopper } = {};
			if (width !== undefined) {
				property.lineWidth = width / mmPerMil;
			}
			if (layer !== undefined) {
				if (!isCopper(layer)) {
					throw new Error('目标板层须为铜层。');
				}
				property.layer = layer;
			}
			for (const line of lines) {
				await assertPcb(id);
				const updated = await eda.pcb_PrimitiveLine.modify(line, property);
				if (!updated || (layer !== undefined && updated.getState_Layer() !== layer)) {
					throw new Error('EDA 未能修改导线宽度或板层。');
				}
			}
		},
		remove: async (id, vias) => {
			await assertPcb(id);
			if (!await eda.pcb_PrimitiveVia.delete(vias)) {
				throw new Error('EDA 未能清除旧过孔。');
			}
		},
		create: async (id, net, point, settings) => {
			await assertPcb(id);
			const via = await eda.pcb_PrimitiveVia.create(net, point.x / mmPerMil, point.y / mmPerMil, settings.hole / mmPerMil, settings.diameter / mmPerMil);
			const viaId = via?.getState_PrimitiveId();
			if (!viaId) {
				throw new Error('EDA 写入过孔失败，本次应用已中断。');
			}
			return viaId;
		},
		commit: async (group, id) => {
			await assertPcb(id);
			return eda.pcb_Document.commitCommandGroup(group);
		},
		rollback: group => eda.pcb_Document.rollbackCommandGroup(group),
	};
}

export async function locateOnPcb(boardId: string, point: Point): Promise<void> {
	await assertPcb(boardId);
	if (!await eda.pcb_Document.navigateToCoordinates(point.x / mmPerMil, point.y / mmPerMil)) {
		throw new Error('EDA 未能定位该位置。');
	}
}

export function requireCommandGroups(): void {
	const document = eda.pcb_Document;
	if (typeof document.beginCommandGroup !== 'function' || typeof document.commitCommandGroup !== 'function' || typeof document.rollbackCommandGroup !== 'function') {
		throw new TypeError('当前编辑器未提供 PCB 命令组接口。请使用已验证的 V4.1.117 或兼容版本。');
	}
}
