import { listSourceConfigs } from "../config.js"
import { createError } from "./errors.js"

export {
	list,
	get
}

function list ({ mode } = {}) {
	const configs = listSourceConfigs()
	if (!mode) return configs
	return configs.filter(function (s) { return s.mode === mode })
}

function get ({ id } = {}) {
	if (!id) throw createError("Source ID is required.", 400)
	const cfg = listSourceConfigs().find(function (s) { return s.id === id })
	if (!cfg) throw createError(`Source not found: ${id}`, 404)
	return cfg
}
