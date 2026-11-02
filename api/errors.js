import { hasCapability, isAdmin, isPaid } from "../db/users.js"

export {
	createError,
	hasCapability,
	isAdmin,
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


