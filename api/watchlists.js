import { createError, hasCapability, isPaid } from "./errors.js"
import { validateAndQualifyWatchlistTopics, resolveTargetUserId, buildOwnerUsernameMap, resolveOwnerUsername } from "../resolver.js"
import { toQualifiedTopicId, isScoredTopic } from "../topic.js"
import { handleWatchlistCreate, handleWatchlistUpdate } from "../notify.js"

export {
	list,
	get,
	create,
	update,
	deleteWatchlist
}

function enrichWatchlist (listObj, db, { stateMap = null, topicMap = null, ownerUsernameMap = null } = {}) {
	if (!listObj) return listObj
	const listOwnerUsername = resolveOwnerUsername(listObj.user_id, db, ownerUsernameMap)
	const enrichedTopics = (listObj.topics || []).map(function (item) {
		const normalized = db.watchlists.normalizeTopicItem(item, listObj.triggers)
		if (!normalized) return item
		const itemOwnerUsername = resolveOwnerUsername(normalized.owner_id, db, ownerUsernameMap)
		const baseItem = itemOwnerUsername ? { ...normalized, owner_username: itemOwnerUsername } : normalized
		const top = topicMap ? topicMap.get(normalized.topic) : (db.topics && typeof db.topics.get === "function" ? db.topics.get(normalized.id, normalized.owner_id) : null)
		if (top && !isScoredTopic(top, db)) {
			return baseItem
		}
		const st = stateMap ? stateMap.get(normalized.topic) : (db.topicState && typeof db.topicState.get === "function" ? db.topicState.get(normalized.id, normalized.owner_id) : null)
		return {
			...baseItem,
			state: {
				score: st ? st.score : 0.0,
				confidence: st ? st.confidence : 0.0,
				thesis: st ? st.thesis : null
			}
		}
	})
	const out = { ...listObj, topics: enrichedTopics }
	if (listOwnerUsername) out.owner_username = listOwnerUsername
	return out
}

function list ({ db, actor, all, all_users, allUsers, user, user_id, userId, owner, owner_id, ownerId } = {}) {
	if (!actor) {
		throw createError("Unauthorized. Please provide a valid auth token.", 401)
	}
	const isAdmin = hasCapability(actor, "admin")
	const isAll = Boolean(all === true || all === "true" || all_users === true || all_users === "true" || allUsers === true || allUsers === "true")
	const rawTargetUser = (user || user_id || userId || owner || owner_id || ownerId) || undefined
	const targetUser = resolveTargetUserId(rawTargetUser, db)
	if (isAll && !isAdmin) {
		throw createError("Forbidden: Listing objects for all users is restricted to admin users.", 403)
	}
	if (targetUser && targetUser !== actor.id && !isAdmin) {
		throw createError("Forbidden: Listing objects for other users is restricted to admin users.", 403)
	}
	let lists
	if (isAdmin && isAll) {
		lists = db.watchlists.list ? db.watchlists.list() : db.watchlists.listForUser(actor.id)
	} else if (isAdmin && targetUser) {
		lists = db.watchlists.listForUser(targetUser)
	} else {
		lists = db.watchlists.listForUser(actor.id)
	}
	const allStates = db.topicState ? db.topicState.list() : []
	const stateMap = new Map()
	for (const st of allStates) {
		stateMap.set(toQualifiedTopicId({ id: st.topic_id, owner_id: st.owner_id }), st)
	}
	const allTopics = db.topics ? db.topics.list() : []
	const topicMap = new Map()
	for (const t of allTopics) {
		topicMap.set(toQualifiedTopicId(t), t)
		topicMap.set(t.id, t)
	}
	const ownerUsernameMap = buildOwnerUsernameMap(db)
	return lists.map(function (listObj) {
		return enrichWatchlist(listObj, db, { stateMap, topicMap, ownerUsernameMap })
	})
}

function get ({ db, actor, id } = {}) {
	if (!actor) {
		throw createError("Unauthorized. Please provide a valid auth token.", 401)
	}
	if (!id) {
		throw createError("Watchlist ID is required.", 400)
	}
	const item = db.watchlists.get(id)
	if (!item || (item.user_id !== actor.id && !hasCapability(actor, "admin"))) {
		throw createError("Watchlist not found.", 404)
	}
	return enrichWatchlist(item, db)
}

function create ({ db, engine, actor, data = {}, appName = "" } = {}) {
	if (!actor) {
		throw createError("Unauthorized.", 401)
	}
	if (!isPaid(actor)) {
		throw createError("Forbidden: Write operations require a paid account.", 403)
	}
	const topics = data.topics !== undefined ? validateAndQualifyWatchlistTopics(data.topics, actor, db) : []
	let created
	try {
		created = db.watchlists.create({
			user_id: actor.id,
			name: data.name,
			topics: topics,
			triggers: data.triggers,
			destinations: data.destinations,
			delivery: data.delivery,
			emails: data.emails,
			channels: data.channels,
			webhook_url: data.webhook_url,
			min_delta: data.min_delta,
			min_confidence: data.min_confidence,
			debounce_ms: data.debounce_ms,
			is_active: data.is_active !== undefined ? data.is_active : true
		})
	} catch (err) {
		throw createError(err.message, 400)
	}
	if (engine && typeof engine.reloadWatchlists === "function") {
		engine.reloadWatchlists().catch(function (err) {
			console.error("[Watchlist] Engine reloadWatchlists error:", err.message)
		})
	}
	handleWatchlistCreate(created, { db, appName }).catch(function (err) {
		console.error("[Watchlist] Welcome email error:", err.message)
	})
	return enrichWatchlist(created, db)
}

function update ({ db, engine, actor, id, data = {}, appName = "" } = {}) {
	if (!actor) {
		throw createError("Unauthorized.", 401)
	}
	if (!isPaid(actor)) {
		throw createError("Forbidden: Write operations require a paid account.", 403)
	}
	if (!id) {
		throw createError("Watchlist ID is required.", 400)
	}
	const existing = db.watchlists.get(id)
	if (!existing || (existing.user_id !== actor.id && !hasCapability(actor, "admin"))) {
		throw createError("Watchlist not found.", 404)
	}
	const updateData = {}
	if (data.name !== undefined) updateData.name = data.name
	if (data.topics !== undefined) {
		updateData.topics = validateAndQualifyWatchlistTopics(data.topics, actor, db)
	}
	if (data.triggers !== undefined) updateData.triggers = data.triggers
	if (data.destinations !== undefined) updateData.destinations = data.destinations
	if (data.delivery !== undefined) updateData.delivery = data.delivery
	if (data.emails !== undefined) updateData.emails = data.emails
	if (data.email !== undefined && data.emails === undefined) updateData.emails = [data.email]
	if (data.channels !== undefined) updateData.channels = data.channels
	if (data.webhook_url !== undefined) updateData.webhook_url = data.webhook_url
	if (data.min_delta !== undefined) updateData.min_delta = data.min_delta
	if (data.min_confidence !== undefined) updateData.min_confidence = data.min_confidence
	if (data.debounce_ms !== undefined) updateData.debounce_ms = data.debounce_ms
	if (data.is_active !== undefined) updateData.is_active = data.is_active
	let updated
	try {
		updated = db.watchlists.update(id, updateData)
	} catch (err) {
		throw createError(err.message, 400)
	}
	if (engine && typeof engine.reloadWatchlists === "function") {
		engine.reloadWatchlists().catch(function (err) {
			console.error("[Watchlist] Engine reloadWatchlists error:", err.message)
		})
	}
	handleWatchlistUpdate(existing, updated, { db, appName }).catch(function (err) {
		console.error("[Watchlist] Update email error:", err.message)
	})
	return enrichWatchlist(updated, db)
}

function deleteWatchlist ({ db, engine, actor, id } = {}) {
	if (!actor) {
		throw createError("Unauthorized.", 401)
	}
	if (!isPaid(actor)) {
		throw createError("Forbidden: Write operations require a paid account.", 403)
	}
	if (!id) {
		throw createError("Watchlist ID is required.", 400)
	}
	const existing = db.watchlists.get(id)
	if (!existing || (existing.user_id !== actor.id && !hasCapability(actor, "admin"))) {
		throw createError("Watchlist not found.", 404)
	}
	db.watchlists.delete(id)
	if (engine && typeof engine.reloadWatchlists === "function") {
		engine.reloadWatchlists().catch(function (err) {
			console.error("[Watchlist] Engine reloadWatchlists error:", err.message)
		})
	}
	return { ok: true, deleted: id }
}

