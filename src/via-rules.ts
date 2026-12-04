export const mmPerMil = 0.0254;

export interface ViaRule {
	scope: 'net' | 'netClass' | 'board';
	name: string;
	hole: number;
	diameter: number;
}

function record(value: unknown): Record<string, unknown> | undefined {
	return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

export function resolveViaClearance(configuration: unknown): number | undefined {
	const spacing = record(record(record(configuration)?.config)?.Spacing);
	const safeSpacing = record(spacing?.['Safe Spacing']);
	const rules = Object.values(safeSpacing ?? {}).map(record).filter(rule => rule !== undefined);
	const rule = rules.find(rule => rule.isSetDefault === true) ?? (rules.length === 1 ? rules[0] : undefined);
	const unit = rule?.unit;
	const rows = rule?.row;
	if ((unit !== 'mil' && unit !== 'mm') || !Array.isArray(rows)) {
		return undefined;
	}
	const viaRow = rows.findIndex(label => typeof label === 'string' && ['via', '过孔', '過孔'].includes(label.trim().toLowerCase()));
	if (viaRow < 0) {
		return undefined;
	}
	const cells = Object.values(record(rule?.tables) ?? {}).flatMap((table) => {
		const matrix = record(table)?.content;
		const row = Array.isArray(matrix) ? matrix[viaRow] : undefined;
		// The UI exposes the lower triangle of the spacing matrix.
		return Array.isArray(row) ? row.slice(0, viaRow + 1) : [];
	});
	const values = cells.filter((cell): cell is number => typeof cell === 'number' && Number.isFinite(cell) && cell >= 0);
	return values.length ? Math.max(...values) * (unit === 'mil' ? mmPerMil : 1) : undefined;
}

export function resolveViaRule(
	configuration: unknown,
	netRules: Array<unknown>,
	netClasses: Array<{ name: string; nets: Array<string> }>,
	net: string,
): ViaRule | undefined {
	const physics = record(record(record(configuration)?.config)?.Physics);
	const sizes = record(physics?.['Via Size']);
	if (!sizes) {
		return undefined;
	}
	const classes = new Set(netClasses.filter(item => item.nets.includes(net)).map(item => item.name));
	const assigned = netRules.map(record).filter((rule) => {
		const size = rule?.['Via Size'];
		return typeof size === 'string' && size !== '' && size !== 'default';
	});
	const direct = assigned.find(rule => rule?.type === 'net' && rule.name === net);
	const viaClass = assigned.find(rule => typeof rule?.name === 'string' && String(rule.type).replace('_', '').toLowerCase() === 'netclass' && classes.has(rule.name));
	const assignedSize = (direct ?? viaClass)?.['Via Size'];
	const entry = typeof assignedSize === 'string'
		? Object.entries(sizes).find(([key, value]) => key === assignedSize || record(value)?.editName === assignedSize)
		: Object.entries(sizes).find(([, value]) => record(value)?.isSetDefault === true);
	if (!entry) {
		return undefined;
	}
	const [key, raw] = entry;
	const rule = record(raw);
	const form = record(rule?.form);
	const hole = form?.viaInnerdiameterDefault;
	const diameter = form?.viaOuterdiameterDefault;
	const unit = rule?.unit;
	if (typeof hole !== 'number' || typeof diameter !== 'number' || !Number.isFinite(diameter) || hole <= 0 || !(diameter > hole) || (unit !== 'mil' && unit !== 'mm')) {
		return undefined;
	}
	const scale = unit === 'mil' ? mmPerMil : 1;
	return { scope: direct ? 'net' : (viaClass ? 'netClass' : 'board'), name: typeof rule?.editName === 'string' ? rule.editName : key, hole: hole * scale, diameter: diameter * scale };
}
