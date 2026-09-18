import * as auth from "./auth.js"
import * as users from "./users.js"
import * as topics from "./topics.js"
import * as watchlists from "./watchlists.js"
import * as sources from "./sources.js"
import * as articles from "./articles.js"
import * as logs from "./logs.js"
import { createError, hasCapability, isPaid } from "./errors.js"

const tools = [
	...(auth.toolDefinitions || []),
	...(topics.toolDefinitions || []),
	...(logs.toolDefinitions || []),
	...(articles.toolDefinitions || []),
	...(sources.toolDefinitions || []),
	...(watchlists.toolDefinitions || []),
	...(users.toolDefinitions || [])
]

export {
	auth,
	users,
	topics,
	watchlists,
	sources,
	articles,
	logs,
	tools,
	createError,
	hasCapability,
	isPaid
}

