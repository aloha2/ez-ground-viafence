import type { BoardSelection, ViaHost } from './commands.ts';
import type { Path, Point, Segment } from './path.ts';
import type { LayoutConstraints, Obstacle, ViaSettings } from './via-layout.ts';
import type { ViaRule } from './via-rules.ts';
import { orderPath, traceGuide } from './path.ts';
import { mmPerMil, resolveViaRule } from './via-rules.ts';

export interface GroundGuide {
	ids: Array<string>;
	net: string;
	layer: TPCB_LayersOfCopper;
	path: Path;
	source: string;
	widthLocked: boolean;
}

export interface PcbPage {
	id: string;
	tabId?: string;
}

export class InvalidGroundGuideError extends Error {
	constructor() {
		super('原导引已删除或不再连续，请重新拾取地线。');
	}
}

function mmPoint(x: number, y: number): Point {
	return { x: x * mmPerMil, y: y * mmPerMil };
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
		return { id: document.uuid, tabId: document.tabId };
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

function padObstacles(pad: IPCB_PrimitivePad, net: string): Array<Obstacle> {
	const position = mmPoint(pad.getState_X(), pad.getState_Y());
	const result: Array<Obstacle> = [];
	const shape = pad.getState_Pad();
	const layer = pad.getState_Layer();
	if (pad.getState_Net() !== net && shape && (isCopper(layer) || layer === EPCB_LayerId.MULTI)) {
		const [kind, width, height] = shape;
		if (typeof width === 'number' && typeof height === 'number') {
			let diameter = width;
			if (kind === EPCB_PrimitivePadShapeType.RECTANGLE) {
				diameter = Math.hypot(width, height);
			}
			else if (kind !== EPCB_PrimitivePadShapeType.REGULAR_POLYGON) {
				diameter = Math.max(width, height);
			}
			if (diameter > 0) {
				result.push({ start: position, end: position, radius: diameter * mmPerMil / 2, reason: '异网焊盘' });
			}
		}
	}
	const hole = pad.getState_Hole();
	if (hole) {
		const diameter = Math.max(hole[1], hole[2] ?? 0);
		const offset = Math.hypot(pad.getState_HoleOffsetX() ?? 0, pad.getState_HoleOffsetY() ?? 0);
		if (diameter > 0) {
			result.push({ start: position, end: position, radius: (diameter / 2 + offset) * mmPerMil, reason: '焊盘钻孔' });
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
	const [nearby, allVias, independentPads] = await Promise.all([
		eda.pcb_Document.getPrimitivesInRegion(
			(Math.min(...points.map(p => p.x)) - margin) / mmPerMil,
			(Math.max(...points.map(p => p.x)) + margin) / mmPerMil,
			(Math.max(...points.map(p => p.y)) + margin) / mmPerMil,
			(Math.min(...points.map(p => p.y)) - margin) / mmPerMil,
			false,
		),
		eda.pcb_PrimitiveVia.getAll(),
		eda.pcb_PrimitivePad.getAll(),
	]);
	const pads = new Map(independentPads.map(pad => [pad.getState_PrimitiveId(), pad]));
	const obstacles: Array<Obstacle> = [];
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
	const componentPads = await Promise.all([...new Set(componentIds)].map(id => eda.pcb_PrimitiveComponent.getAllPinsByPrimitiveId(id)));
	for (const pad of componentPads.flatMap(group => group ?? [])) {
		pads.set(pad.getState_PrimitiveId(), pad);
	}
	for (const pad of pads.values()) {
		obstacles.push(...padObstacles(pad, net));
	}
	const vias = allVias.map(via => ({
		...mmPoint(via.getState_X(), via.getState_Y()),
		id: via.getState_PrimitiveId(),
		diameter: via.getState_Diameter() * mmPerMil,
		hole: via.getState_HoleDiameter() * mmPerMil,
		sameNet: via.getState_Net() === net,
		replaceable: via.getState_ViaType() === EPCB_PrimitiveViaType.VIA && !via.getState_PrimitiveLock(),
	}));
	return { vias, obstacles };
}

export async function readGroundGuide(boardId: string, ids?: Array<string>): Promise<GroundGuide> {
	await assertPcb(boardId);
	const primitives = ids ? await eda.pcb_PrimitiveLine.get(ids) : await eda.pcb_SelectControl.getAllSelectedPrimitives();
	if (ids && primitives.length !== ids.length) {
		throw new Error('导引中的铜线已删除或拆分，请重新拾取地线。');
	}
	if (primitives.some(primitive => primitive.getState_PrimitiveType() === EPCB_PrimitiveType.ARC || primitive.getState_PrimitiveType() === EPCB_PrimitiveType.POLYLINE)) {
		throw new Error('请选择铜线直线段。折角处可选多段直线。');
	}
	return groundGuideFromLines(primitives.filter((primitive): primitive is IPCB_PrimitiveLine => primitive.getState_PrimitiveType() === EPCB_PrimitiveType.LINE));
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

export async function pickGroundGuide(boardId: string, lineId: string): Promise<{ guide: GroundGuide; fork: boolean }> {
	await assertPcb(boardId);
	const seed = await eda.pcb_PrimitiveLine.get(lineId);
	const net = seed?.getState_Net();
	const layer = seed?.getState_Layer();
	if (!net || layer === undefined || !isCopper(layer)) {
		throw new Error('请点击一段已分配网络的铜线。');
	}
	const lines = await eda.pcb_PrimitiveLine.getAll(net, layer);
	const inputs = lines.map(line => ({
		id: line.getState_PrimitiveId(),
		...lineSegment(line),
	}));
	const { ids, fork } = traceGuide(inputs, lineId);
	return { guide: await readGroundGuide(boardId, ids), fork };
}

export async function readCopperLayerNames(boardId: string) {
	await assertPcb(boardId);
	const [rawLayers, language] = await Promise.all([
		eda.pcb_Layer.getAllLayers(),
		eda.sys_I18n?.getCurrentLanguage().catch(() => undefined),
	]);
	await assertPcb(boardId);
	return Object.fromEntries(rawLayers.filter(layer => isCopper(layer.id)).map(layer => [layer.id, displayCopperLayer(layer.id, layer.name, language)]));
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

export async function readViaRule(boardId: string, net: string): Promise<ViaRule | undefined> {
	try {
		await assertPcb(boardId);
		const [config, netRules, netClasses] = await Promise.all([
			eda.pcb_Drc.getCurrentRuleConfiguration(),
			eda.pcb_Drc.getNetRules(),
			eda.pcb_Drc.getAllNetClasses().catch(() => []),
		]);
		await assertPcb(boardId);
		return resolveViaRule(config, netRules ?? [], netClasses ?? [], net);
	}
	catch {
		return undefined;
	}
}

export async function readGroundSelection(boardId: string, settings: ViaSettings, ids?: Array<string>): Promise<BoardSelection> {
	return readSelectionObstacles(boardId, settings, await readGroundGuide(boardId, ids));
}

export async function readPinnedGuide(boardId: string, guide: GroundGuide): Promise<GroundGuide> {
	await assertPcb(boardId);
	const ids = new Set(guide.ids);
	const copper = await eda.pcb_PrimitiveLine.getAll(guide.net, guide.layer);
	const lines = copper.filter(line => ids.has(line.getState_PrimitiveId()));
	await assertPcb(boardId);
	if (lines.length !== ids.size) {
		throw new InvalidGroundGuideError();
	}
	try {
		return groundGuideFromLines(lines);
	}
	catch {
		throw new InvalidGroundGuideError();
	}
}

export async function removeGroundGuide(boardId: string, guide: GroundGuide): Promise<number> {
	const live = await readPinnedGuide(boardId, guide);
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

async function readSelectionObstacles(boardId: string, settings: ViaSettings, { path, net, layer, source, ids, widthLocked }: GroundGuide): Promise<BoardSelection> {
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
		changeWidth: async (id, lines, width) => {
			for (const line of lines) {
				await assertPcb(id);
				if (!await eda.pcb_PrimitiveLine.modify(line, { lineWidth: width / mmPerMil })) {
					throw new Error('EDA 未能修改导引线宽。');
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
