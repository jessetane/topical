import { parseTopicId, toQualifiedTopicId, parseDependencies, isCompositeTopic, DEFAULT_OWNER } from "./topic.js"
import { resolveEffectiveTopic, resolveTopicRef } from "./resolver.js"

export class DAGResolver {
	constructor(options = {}) {
		this.rankCache = new Map()
	}

	clearCache() {
		this.rankCache.clear()
	}

	resolveTopic(topicRef, db, ownerCtx = null) {
		const parsed = (db && ownerCtx ? resolveTopicRef(topicRef, ownerCtx, db) : null) || parseTopicId(topicRef)
		if (db && db.topics && typeof db.topics.get === "function") {
			return db.topics.get(parsed.id, parsed.owner_id) || (parsed.owner_id ? db.topics.get(parsed.id, DEFAULT_OWNER) : null) || null
		}
		return null
	}

	validateRegistration(newTopic, db, callerOwnerId = DEFAULT_OWNER) {
		const parsedNew = parseTopicId(newTopic)
		const newQualified = toQualifiedTopicId(parsedNew)
		const deps = parseDependencies(newTopic)
		for (const [depRef] of Object.entries(deps)) {
			const parsedDep = parseTopicId(depRef)
			const depQualified = toQualifiedTopicId(parsedDep)
			if (depQualified === newQualified) {
				throw new Error(`Self-referential dependency detected: ${newQualified} cannot depend on itself`)
			}
			const depTopic = this.resolveTopic(depQualified, db)
			if (!depTopic) {
				throw new Error(`Dependent topic "${depQualified}" does not exist`)
			}
			if (depTopic.is_public === 0 && depTopic.owner_id !== parsedNew.owner_id) {
				throw new Error(`Unauthorized dependency: Topic "${newQualified}" cannot depend on private topic "${depQualified}" owned by "${depTopic.owner_id}"`)
			}
		}
		this.checkAcyclic(newQualified, deps, db, [newQualified])
		this.clearCache()
		return true
	}

	checkAcyclic(targetQualified, currentDeps, db, path = []) {
		for (const depRef of Object.keys(currentDeps)) {
			const parsedDep = parseTopicId(depRef)
			const depQualified = toQualifiedTopicId(parsedDep)
			if (path.includes(depQualified)) {
				throw new Error(`Cyclic dependency detected: ${[...path, depQualified].join(" -> ")}`)
			}
			const depTopic = this.resolveTopic(depQualified, db)
			if (depTopic) {
				const nestedDeps = parseDependencies(depTopic)
				if (Object.keys(nestedDeps).length > 0) {
					this.checkAcyclic(targetQualified, nestedDeps, db, [...path, depQualified])
				}
			}
		}
	}

	getTopologicalRank(topicRef, db) {
		const qualified = toQualifiedTopicId(topicRef)
		if (this.rankCache.has(qualified)) {
			return this.rankCache.get(qualified)
		}
		const topic = this.resolveTopic(qualified, db)
		if (!topic) {
			this.rankCache.set(qualified, 0)
			return 0
		}
		const deps = parseDependencies(topic)
		const depKeys = Object.keys(deps)
		if (depKeys.length === 0) {
			this.rankCache.set(qualified, 0)
			return 0
		}
		const ownerCtx = { id: topic.owner_id }
		let maxSubRank = 0
		for (const depRef of depKeys) {
			const depResolved = (db ? resolveTopicRef(depRef, ownerCtx, db) : null) || parseTopicId(depRef)
			const subRank = this.getTopologicalRank(toQualifiedTopicId(depResolved), db)
			if (subRank > maxSubRank) {
				maxSubRank = subRank
			}
		}
		const rank = 1 + maxSubRank
		this.rankCache.set(qualified, rank)
		return rank
	}

	getFlatLeafDependencies(topicRef, db) {
		const leaves = new Set()
		const visited = new Set()
		function traverse(currentRef, self) {
			const qualified = toQualifiedTopicId(currentRef)
			if (visited.has(qualified)) return
			visited.add(qualified)
			const topic = self.resolveTopic(qualified, db)
			if (!topic) {
				leaves.add(qualified)
				return
			}
			const deps = parseDependencies(topic)
			const depKeys = Object.keys(deps)
			if (depKeys.length === 0) {
				leaves.add(qualified)
				return
			}
			const ownerCtx = { id: topic.owner_id }
			for (const depKey of depKeys) {
				const depResolved = (db ? resolveTopicRef(depKey, ownerCtx, db) : null) || parseTopicId(depKey)
				traverse(toQualifiedTopicId(depResolved), self)
			}
		}
		traverse(topicRef, this)
		return Array.from(leaves)
	}

	getActiveLeaves(watchedTopicRefs, db) {
		const leafUnion = new Set()
		for (const ref of watchedTopicRefs) {
			const leaves = this.getFlatLeafDependencies(ref, db)
			for (const leaf of leaves) {
				leafUnion.add(leaf)
			}
		}
		const queue = Array.from(leafUnion)
		while (queue.length > 0) {
			const leafRef = queue.shift()
			const topic = this.resolveTopic(leafRef, db)
			if (!topic) continue
			const ownerCtx = { id: topic.owner_id }
			const effectiveThemes = resolveEffectiveTopic(topic, db)?.themes || []
			for (const themeRef of effectiveThemes) {
				const themeResolved = (db ? resolveTopicRef(themeRef, ownerCtx, db) : null) || parseTopicId(themeRef)
				const themeLeaves = this.getFlatLeafDependencies(toQualifiedTopicId(themeResolved), db)
				for (const tl of themeLeaves) {
					if (!leafUnion.has(tl)) {
						leafUnion.add(tl)
						queue.push(tl)
					}
				}
			}
		}
		return Array.from(leafUnion)
	}

	getAncestorComposites(leafRefs, scopeTopics, db) {
		const leafSet = new Set(leafRefs.map(toQualifiedTopicId))
		const affectedComposites = new Set()
		const compositeCandidates = new Set()
		const topicList = Array.isArray(scopeTopics) ? scopeTopics : []
		for (const item of topicList) {
			const qualified = toQualifiedTopicId(item)
			const topic = this.resolveTopic(qualified, db)
			if (!topic) continue
			const deps = parseDependencies(topic)
			if (Object.keys(deps).length > 0) {
				compositeCandidates.add(qualified)
				const visited = new Set([qualified])
				const queue = [topic]
				while (queue.length > 0) {
					const curr = queue.shift()
					const currDeps = parseDependencies(curr)
					for (const depRef of Object.keys(currDeps)) {
						const depQualified = toQualifiedTopicId(depRef)
						if (visited.has(depQualified)) continue
						visited.add(depQualified)
						const depTopic = this.resolveTopic(depQualified, db)
						if (depTopic) {
							const depDeps = parseDependencies(depTopic)
							if (Object.keys(depDeps).length > 0) {
								compositeCandidates.add(depQualified)
								queue.push(depTopic)
							}
						}
					}
				}
			}
		}
		for (const compQualified of compositeCandidates) {
			const leaves = this.getFlatLeafDependencies(compQualified, db)
			const touches = leaves.some(function(leaf) {
				return leafSet.has(leaf)
			})
			if (touches) {
				affectedComposites.add(compQualified)
			}
		}
		const ranked = []
		for (const compQualified of affectedComposites) {
			const rank = this.getTopologicalRank(compQualified, db)
			ranked.push({ id: compQualified, rank: rank })
		}
		ranked.sort(function(a, b) {
			return a.rank - b.rank
		})
		return ranked
	}

	getSubtreeComposites(compTopic, db, visited = new Set()) {
		const qualified = toQualifiedTopicId(compTopic)
		if (visited.has(qualified)) return []
		visited.add(qualified)
		const composites = []
		const rawDeps = parseDependencies(compTopic)
		const ownerCtx = { id: compTopic.owner_id }
		for (const depRef of Object.keys(rawDeps)) {
			const depTopic = this.resolveTopic(depRef, db, ownerCtx)
			if (depTopic && isCompositeTopic(depTopic)) {
				composites.push(...this.getSubtreeComposites(depTopic, db, visited))
			}
		}
		composites.push(compTopic)
		return composites
	}

	getSubtreeLeaves(compTopic, db, visited = new Set()) {
		const leaves = []
		const rawDeps = parseDependencies(compTopic)
		const ownerCtx = { id: compTopic.owner_id }
		for (const depRef of Object.keys(rawDeps)) {
			const parsed = (db ? resolveTopicRef(depRef, ownerCtx, db) : null) || parseTopicId(depRef)
			const depQualified = toQualifiedTopicId(parsed)
			if (visited.has(depQualified)) continue
			visited.add(depQualified)
			const depTopic = this.resolveTopic(depQualified, db, ownerCtx)
			if (depTopic && isCompositeTopic(depTopic)) {
				leaves.push(...this.getSubtreeLeaves(depTopic, db, visited))
			} else {
				leaves.push(parsed)
			}
		}
		return leaves
	}
}
