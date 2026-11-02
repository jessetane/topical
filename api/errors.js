export {
	createError,
	hasCapability,
	isPaid
}

function createError (message, status = 400) {
	const err = new Error(message)
	err.isUser = true
	err.status = status
	err.statusCode = status
	err.code = status
	return err
}

function hasCapability (user, cap) {
	if (!user) return false
	if (cap === "admin" && user.isAdmin) return true
	let caps = user.capabilities
	if (typeof caps === "string") {
		try { caps = JSON.parse(caps) } catch { caps = [] }
	}
	if (!Array.isArray(caps)) return false
	return caps.includes("admin") || caps.includes(cap)
}

function isPaid (user) {
	if (!user) return false
	return hasCapability(user, "paid")
}

