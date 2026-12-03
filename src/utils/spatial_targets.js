export const TARGET_MODES = ['position', 'area'];

// Coordinates name standing blocks, consistent with mineflayer's goals.
export function targetDistance(position, target) {
    return Math.hypot(Math.floor(position.x) - target.x, target.mode === 'area' ? 0 : Math.floor(position.y) - target.y, Math.floor(position.z) - target.z);
}

export function coordinateTarget(x, y, z, radius, mode = 'position') {
    if (!TARGET_MODES.includes(mode)) throw new Error('Target mode must be position or area.');
    if (![x, y, z, radius].every(Number.isFinite) || radius < 0) throw new Error('Coordinates and radius must be finite; radius cannot be negative.');
    if (mode === 'position' && (y < -64 || y >= 320)) throw new Error('Target height must be between -64 (inclusive) and 320 (exclusive).');
    return { mode, x: Math.floor(x), y: mode === 'area' ? null : Math.floor(y), z: Math.floor(z), radius };
}

// Existing prose landmarks stay prose. Explicit coordinate forms must validate;
// a typo must not silently turn a typed meeting into an ambiguous landmark.
export function meetingTarget(meeting) {
    const value = meeting.trim();
    const typed = /^(area|position)\s*\(/i.exec(value);
    if (!typed) return { mode: 'landmark', description: value };
    const match = /^(area|position)\s*\(([^()]*)\)$/i.exec(value);
    const usage = 'Meeting must be area(x,z,radius) or position(x,y,z,radius).';
    if (!match) throw new Error(usage);
    const mode = match[1].toLowerCase();
    const parts = match[2].split(',').map(s => s.trim());
    if (parts.some(s => !s) || parts.length !== (mode === 'area' ? 3 : 4)) throw new Error(usage);
    const values = parts.map(Number);
    return mode === 'area' ? coordinateTarget(values[0], 0, values[1], values[2], mode)
        : coordinateTarget(...values, mode);
}
