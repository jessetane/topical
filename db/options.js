const DURATION_MS = { m: 60000, h: 3600000, d: 86400000, w: 7 * 86400000 }
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/i

export function createBadOptionError (message) {
	const err = new Error(message)
	err.status = 400
	err.statusCode = 400
	return err
}

export function parseIntOption (val, fallback, name) {
	if (val === undefined || val === null) return fallback
	if (typeof val !== "number" && typeof val !== "string") {
		throw createBadOptionError(`${name} must be a valid integer.`)
	}
	if (typeof val === "string" && val.trim() === "") return fallback
	const num = typeof val === "number" ? val : Number(val.trim())
	if (!Number.isSafeInteger(num)) {
		throw createBadOptionError(`${name} must be a valid integer.`)
	}
	return num
}

export function parseNumberOption (val, fallback, name) {
	if (val === undefined || val === null) return fallback
	if (typeof val !== "number" && typeof val !== "string") {
		throw createBadOptionError(`${name} must be a valid number.`)
	}
	if (typeof val === "string" && val.trim() === "") return fallback
	const num = typeof val === "number" ? val : Number(val.trim())
	if (!Number.isFinite(num)) {
		throw createBadOptionError(`${name} must be a valid number.`)
	}
	return num
}

export function parseBooleanOption (val, fallback, name) {
	if (val === undefined || val === null) return fallback
	if (typeof val === "boolean") return val
	if (typeof val === "number") {
		if (val === 1) return true
		if (val === 0) return false
		throw createBadOptionError(`${name} must be a boolean ('true' or 'false').`)
	}
	if (typeof val === "string") {
		const trimmed = val.trim().toLowerCase()
		if (!trimmed) return fallback
		if (trimmed === "true" || trimmed === "1") return true
		if (trimmed === "false" || trimmed === "0") return false
	}
	throw createBadOptionError(`${name} must be a boolean ('true' or 'false').`)
}

export function parseTimeOption (val, name) {
	if (val === undefined || val === null) return null
	if (typeof val !== "number" && typeof val !== "string") {
		throw createBadOptionError(`${name} must be an epoch ms timestamp, ISO date, or relative duration (e.g. '24h', '7d').`)
	}
	if (typeof val === "number") {
		if (!Number.isFinite(val)) {
			throw createBadOptionError(`${name} must be a valid epoch ms timestamp.`)
		}
		return val
	}
	const trimmed = val.trim()
	if (!trimmed) return null
	const durMatch = trimmed.match(/^(\d+(?:\.\d+)?)\s*([mhdw])$/i)
	if (durMatch) {
		const amount = Number(durMatch[1])
		const unit = durMatch[2].toLowerCase()
		if (Number.isFinite(amount)) {
			return Date.now() - Math.round(amount * DURATION_MS[unit])
		}
	}
	if (ISO_DATE_RE.test(trimmed)) {
		const ts = Date.parse(trimmed)
		if (Number.isFinite(ts)) return ts
	}
	if (/^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(trimmed)) {
		const num = Number(trimmed)
		if (Number.isFinite(num)) return num
	}
	throw createBadOptionError(`${name} must be an epoch ms timestamp, ISO date, or relative duration (e.g. '24h', '7d').`)
}

export function parseIncludeOption (val, allowedValues = []) {
	const allowed = new Set(allowedValues.map(function (s) { return s.toLowerCase() }))
	const out = new Set()
	if (val === undefined || val === null) return out
	if (typeof val !== "string") {
		throw createBadOptionError(`include must be one of: ${Array.from(allowed).join(", ")}.`)
	}
	const trimmed = val.trim().toLowerCase()
	if (!trimmed) return out
	const parts = trimmed.split(",").map(function (s) { return s.trim() }).filter(Boolean)
	for (const p of parts) {
		if (!allowed.has(p)) {
			throw createBadOptionError(`Invalid include field '${p}'. Allowed: ${Array.from(allowed).join(", ")}.`)
		}
		out.add(p)
	}
	return out
}
