import { parseTopicId, toQualifiedTopicId, getTemplate, DEFAULT_OWNER } from "./topic.js"

export class DAGResolver {
	constructor(options = {}) {
		this.rankCache = new Map()
	}

	clearCache() {
		this.rankCache.clear()
	}

	async resolveTopic(topicRef, getTopicFn) {
		const parsed = parseTopicId(topicRef)
		const topic = await getTopicFn(parsed.id, parsed.owner_id)
		if (topic) return topic
		return null
	}

	parseDependencies(topic) {
		if (!topic || !topic.dependencies) return {}
		if (typeof topic.dependencies === "string") {
			try {
				return JSON.parse(topic.dependencies)
			} catch (err) {
				return {}
			}
		}
		return topic.dependencies
	}

	async validateRegistration(newTopic, getTopicFn, callerOwnerId = DEFAULT_OWNER) {
		const parsedNew = parseTopicId(newTopic)
		const newQualified = toQualifiedTopicId(parsedNew)
		const deps = this.parseDependencies(newTopic)

		for (const [depRef] of Object.entries(deps)) {
			const parsedDep = parseTopicId(depRef)
			const depQualified = toQualifiedTopicId(parsedDep)
			if (depQualified === newQualified) {
				throw new Error(`Self-referential dependency detected: ${newQualified} cannot depend on itself`)
			}
			const depTopic = await this.resolveTopic(depQualified, getTopicFn)
			if (!depTopic) {
				throw new Error(`Dependent topic "${depQualified}" does not exist`)
			}
			if (depTopic.is_public === 0 && depTopic.owner_id !== parsedNew.owner_id) {
				throw new Error(`Unauthorized dependency: Topic "${newQualified}" cannot depend on private topic "${depQualified}" owned by "${depTopic.owner_id}"`)
			}
		}

		await this.checkAcyclic(newQualified, deps, getTopicFn, [newQualified])
		this.clearCache()
		return true
	}

	async checkAcyclic(targetQualified, currentDeps, getTopicFn, path = []) {
		for (const depRef of Object.keys(currentDeps)) {
			const parsedDep = parseTopicId(depRef)
			const depQualified = toQualifiedTopicId(parsedDep)
			if (path.includes(depQualified)) {
				throw new Error(`Cyclic dependency detected: ${[...path, depQualified].join(" -> ")}`)
			}
			const depTopic = await this.resolveTopic(depQualified, getTopicFn)
			if (depTopic) {
				const nestedDeps = this.parseDependencies(depTopic)
				if (Object.keys(nestedDeps).length > 0) {
					await this.checkAcyclic(targetQualified, nestedDeps, getTopicFn, [...path, depQualified])
				}
			}
		}
	}

	async getTopologicalRank(topicRef, getTopicFn) {
		const qualified = toQualifiedTopicId(topicRef)
		if (this.rankCache.has(qualified)) {
			return this.rankCache.get(qualified)
		}
		const topic = await this.resolveTopic(qualified, getTopicFn)
		if (!topic) {
			this.rankCache.set(qualified, 0)
			return 0
		}
		const deps = this.parseDependencies(topic)
		const depKeys = Object.keys(deps)
		if (depKeys.length === 0) {
			this.rankCache.set(qualified, 0)
			return 0
		}
		let maxSubRank = 0
		for (const depRef of depKeys) {
			const subRank = await this.getTopologicalRank(depRef, getTopicFn)
			if (subRank > maxSubRank) {
				maxSubRank = subRank
			}
		}
		const rank = 1 + maxSubRank
		this.rankCache.set(qualified, rank)
		return rank
	}

	async getFlatLeafDependencies(topicRef, getTopicFn) {
		const leaves = new Set()
		const visited = new Set()
		async function traverse(currentRef, self) {
			const qualified = toQualifiedTopicId(currentRef)
			if (visited.has(qualified)) return
			visited.add(qualified)
			const topic = await self.resolveTopic(qualified, getTopicFn)
			if (!topic) {
				leaves.add(qualified)
				return
			}
			const deps = self.parseDependencies(topic)
			const depKeys = Object.keys(deps)
			if (depKeys.length === 0) {
				leaves.add(qualified)
				return
			}
			for (const depKey of depKeys) {
				await traverse(depKey, self)
			}
		}
		await traverse(topicRef, this)
		return Array.from(leaves)
	}

	parseThemes(topic) {
		if (!topic || !topic.themes) return []
		if (Array.isArray(topic.themes)) return topic.themes
		if (typeof topic.themes === "string") {
			try {
				const parsed = JSON.parse(topic.themes)
				return Array.isArray(parsed) ? parsed : []
			} catch {
				return []
			}
		}
		return []
	}

	async resolveEffectiveThemes(topic, getTopicFn) {
		const themes = new Set()
		let curr = topic
		let depth = 0
		while (curr && depth < 5) {
			for (const th of this.parseThemes(curr)) {
				if (typeof th === "string" && th.trim()) {
					themes.add(th.trim())
				}
			}
			if (!curr.extends) break
			const parentParsed = parseTopicId(curr.extends)
			const canonicalId = String(parentParsed.id).toLowerCase().trim()
			let parent = await getTopicFn(canonicalId, parentParsed.owner_id)
			if (!parent && canonicalId !== parentParsed.id) {
				parent = await getTopicFn(parentParsed.id, parentParsed.owner_id)
			}
			if (!parent) {
				parent = getTemplate(canonicalId)
			}
			curr = parent
			depth++
		}
		return Array.from(themes)
	}

	async getActiveLeaves(watchedTopicRefs, getTopicFn) {
		const leafUnion = new Set()
		for (const ref of watchedTopicRefs) {
			const leaves = await this.getFlatLeafDependencies(ref, getTopicFn)
			for (const leaf of leaves) {
				leafUnion.add(leaf)
			}
		}
		const queue = Array.from(leafUnion)
		while (queue.length > 0) {
			const leafRef = queue.shift()
			const topic = await this.resolveTopic(leafRef, getTopicFn)
			if (!topic) continue
			const effectiveThemes = await this.resolveEffectiveThemes(topic, getTopicFn)
			for (const themeRef of effectiveThemes) {
				const themeLeaves = await this.getFlatLeafDependencies(themeRef, getTopicFn)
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

	async getAncestorComposites(leafRefs, scopeTopics, getTopicFn) {
		const leafSet = new Set(leafRefs.map(toQualifiedTopicId))
		const affectedComposites = new Set()
		const compositeCandidates = new Set()
		const topicList = Array.isArray(scopeTopics) ? scopeTopics : []
		for (const item of topicList) {
			const qualified = toQualifiedTopicId(item)
			const topic = await this.resolveTopic(qualified, getTopicFn)
			if (!topic) continue
			const deps = this.parseDependencies(topic)
			if (Object.keys(deps).length > 0) {
				compositeCandidates.add(qualified)
				const visited = new Set([qualified])
				const queue = [topic]
				while (queue.length > 0) {
					const curr = queue.shift()
					const currDeps = this.parseDependencies(curr)
					for (const depRef of Object.keys(currDeps)) {
						const depQualified = toQualifiedTopicId(depRef)
						if (visited.has(depQualified)) continue
						visited.add(depQualified)
						const depTopic = await this.resolveTopic(depQualified, getTopicFn)
						if (depTopic) {
							const depDeps = this.parseDependencies(depTopic)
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
			const leaves = await this.getFlatLeafDependencies(compQualified, getTopicFn)
			const touches = leaves.some(function(leaf) {
				return leafSet.has(leaf)
			})
			if (touches) {
				affectedComposites.add(compQualified)
			}
		}
		const ranked = []
		for (const compQualified of affectedComposites) {
			const rank = await this.getTopologicalRank(compQualified, getTopicFn)
			ranked.push({ id: compQualified, rank: rank })
		}
		ranked.sort(function(a, b) {
			return a.rank - b.rank
		})
		return ranked
	}
}
