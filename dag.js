import { TopicType } from "./types.js"
import { parseTopicId, toQualifiedTopicId } from "./topic.js"

export class DAGResolver {
	constructor(options = {}) {
		this.rankCache = new Map()
	}

	clearCache() {
		this.rankCache.clear()
	}

	async resolveTopic(topicRef, getTopicFn) {
		const parsed = parseTopicId(topicRef)
		const qualified = `${parsed.owner_id}/${parsed.id}`
		const topic = await getTopicFn(parsed.id, parsed.owner_id)
		if (topic) return topic
		if (parsed.owner_id === "global") {
			return {
				id: parsed.id,
				owner_id: "global",
				type: TopicType.EQUITY,
				is_public: 1,
				queries_json: { tickers: [parsed.id], keywords: [parsed.id] },
				prompts_json: {},
				dependencies_json: {},
				config_json: {}
			}
		}
		return null
	}

	parseDependencies(topic) {
		if (!topic || !topic.dependencies_json) return {}
		if (typeof topic.dependencies_json === "string") {
			try {
				return JSON.parse(topic.dependencies_json)
			} catch (err) {
				return {}
			}
		}
		return topic.dependencies_json
	}

	async validateRegistration(newTopic, getTopicFn, callerOwnerId = "global") {
		const parsedNew = parseTopicId(`${newTopic.owner_id || callerOwnerId}/${newTopic.id}`)
		const newQualified = `${parsedNew.owner_id}/${parsedNew.id}`
		const deps = this.parseDependencies(newTopic)
		const visited = new Set([newQualified])

		for (const [depRef, weight] of Object.entries(deps)) {
			const parsedDep = parseTopicId(depRef)
			const depQualified = `${parsedDep.owner_id}/${parsedDep.id}`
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
			const depQualified = `${parsedDep.owner_id}/${parsedDep.id}`
			if (path.includes(depQualified)) {
				throw new Error(`Cyclic dependency detected: ${[...path, depQualified].join(" -> ")}`)
			}
			const depTopic = await this.resolveTopic(depQualified, getTopicFn)
			if (depTopic && depTopic.type === TopicType.COMPOSITE) {
				const nestedDeps = this.parseDependencies(depTopic)
				await this.checkAcyclic(targetQualified, nestedDeps, getTopicFn, [...path, depQualified])
			}
		}
	}

	async getTopologicalRank(topicRef, getTopicFn) {
		const qualified = toQualifiedTopicId(topicRef)
		if (this.rankCache.has(qualified)) {
			return this.rankCache.get(qualified)
		}
		const topic = await this.resolveTopic(qualified, getTopicFn)
		if (!topic || topic.type !== TopicType.COMPOSITE) {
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
			if (topic.type !== TopicType.COMPOSITE) {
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

	async getActiveLeaves(watchedTopicRefs, getTopicFn) {
		const leafUnion = new Set()
		for (const ref of watchedTopicRefs) {
			const leaves = await this.getFlatLeafDependencies(ref, getTopicFn)
			for (const leaf of leaves) {
				leafUnion.add(leaf)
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
			const ref = typeof item === "string" ? item : `${item.owner_id || "global"}/${item.id}`
			const qualified = toQualifiedTopicId(ref)
			const topic = await this.resolveTopic(qualified, getTopicFn)
			if (!topic) continue
			if (topic.type === TopicType.COMPOSITE) {
				compositeCandidates.add(qualified)
				const visited = new Set([qualified])
				const queue = [topic]
				while (queue.length > 0) {
					const curr = queue.shift()
					const deps = this.parseDependencies(curr)
					for (const depRef of Object.keys(deps)) {
						const depQualified = toQualifiedTopicId(depRef)
						if (visited.has(depQualified)) continue
						visited.add(depQualified)
						const depTopic = await this.resolveTopic(depQualified, getTopicFn)
						if (depTopic && depTopic.type === TopicType.COMPOSITE) {
							compositeCandidates.add(depQualified)
							queue.push(depTopic)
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
