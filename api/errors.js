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
	if (!user || !Array.isArray(user.capabilities)) return false
	return user.capabilities.includes("admin") || user.capabilities.includes(cap)
}

function isPaid (user) {
	if (!user) return false
	return hasCapability(user, "paid")
}
