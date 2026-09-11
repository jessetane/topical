import { BaseSource } from "./base.js"
import { loadSourceConfig } from "../config.js"
import { resolveTopicSources, interpolateTopicTemplate } from "../resolver.js"

const socialConfig = loadSourceConfig("social")

export class RedditSource extends BaseSource {
	constructor(userAgent = null) {
		super("Reddit")
		const currentAppName = process.env.APP_NAME || "Sentinel"
		const currentAppSlug = currentAppName.toLowerCase().replace(/\s+/g, "_")
		this.userAgent = userAgent || process.env.REDDIT_USER_AGENT || (socialConfig.reddit && socialConfig.reddit.user_agent) || `${currentAppName}Bot/1.0 (by /u/${currentAppSlug}_bot)`
		this.lastSubredditPost = new Map() // sub -> newest fullname (e.g. t3_...)
	}

	async fetchArticles(options = {}) {
		const articles = []
		const leafTopics = options.leafTopics || []
		let subs = options.subreddits || null
		const subToOriginTemplates = new Map()

		if (!subs) {
			if (!Array.isArray(leafTopics) || leafTopics.length === 0) return []
			const activeSubs = new Set()
			for (const topic of leafTopics) {
				const sources = resolveTopicSources(topic)
				for (const s of sources) {
					if (typeof s === "string" && s.trim().toLowerCase().startsWith("reddit:")) {
						const rawTemplate = s.trim().toLowerCase()
						const interpolated = interpolateTopicTemplate(s, topic)
						for (const item of interpolated) {
							const sub = item.slice(7).trim().replace(/^r\//i, "").replace(/\/+$/, "").toLowerCase()
							if (sub) {
								activeSubs.add(sub)
								if (!subToOriginTemplates.has(sub)) subToOriginTemplates.set(sub, new Set())
								subToOriginTemplates.get(sub).add(rawTemplate)
							}
						}
					}
				}
			}
			subs = Array.from(activeSubs)
			if (subs.length === 0) return []
		}

		const store = options.store || null
		const lookbackMs = options.lookbackMs || options.windowMs || 0
		const cutoff = lookbackMs > 0 ? (Date.now() - lookbackMs) : 0
		const batch = this.createBatchContext()
		for (const sub of subs) {
			let lastPost = this.lastSubredditPost.get(sub)
			if (!lastPost && store && lookbackMs === 0) {
				lastPost = store.getKV(`reddit_lastPost_${sub}`, null)
				if (lastPost) this.lastSubredditPost.set(sub, lastPost)
			}
			let afterParam = ""
			const maxPages = lookbackMs > 0 ? 10 : 1
			let reachedCutoff = false
			for (let page = 0; page < maxPages; page++) {
				if (reachedCutoff) break
				const beforeParam = (lastPost && lookbackMs === 0 && page === 0) ? `&before=${encodeURIComponent(lastPost)}` : ""
				const afterQuery = afterParam ? `&after=${encodeURIComponent(afterParam)}` : ""
				const limit = lookbackMs > 0 ? 100 : 25
				const url = `https://www.reddit.com/r/${sub}/new.json?limit=${limit}${beforeParam}${afterQuery}`
				try {
					const { notModified, status, response: res } = await this.fetchWithConditionalCache(url, {
						headers: { "User-Agent": this.userAgent }
					})
					if (notModified) {
						if (store?.recordSourceSuccess) store.recordSourceSuccess(`reddit:${sub}`, "Reddit")
						else if (store?.sourceHealth) store.sourceHealth.recordSuccess(`reddit:${sub}`, "Reddit")
						break
					}
					if (!res || !res.ok) {
						const httpStatus = res?.status || status || 0
						const statusText = res?.statusText || "Unknown"
						console.error(`[RedditSource] HTTP ${httpStatus} (${statusText}) fetching r/${sub}`)
						if (store?.recordSourceError) store.recordSourceError(`reddit:${sub}`, "Reddit", httpStatus, `HTTP ${httpStatus} (${statusText})`)
						else if (store?.sourceHealth) store.sourceHealth.recordError(`reddit:${sub}`, "Reddit", httpStatus, `HTTP ${httpStatus} (${statusText})`)
						break
					}
					if (store?.recordSourceSuccess) store.recordSourceSuccess(`reddit:${sub}`, "Reddit")
					else if (store?.sourceHealth) store.sourceHealth.recordSuccess(`reddit:${sub}`, "Reddit")
					const data = await res.json()
					const posts = data.data?.children || []
					if (posts.length === 0) break
					if (posts.length > 0 && lookbackMs === 0 && page === 0) {
						const newestName = posts[0].data?.name || (posts[0].data?.id ? `t3_${posts[0].data.id}` : null)
						if (newestName) {
							this.lastSubredditPost.set(sub, newestName)
							if (store) store.setKV(`reddit_lastPost_${sub}`, newestName)
						}
					}
					for (const post of posts) {
						const item = post.data
						if (!item || (item.is_self && !item.selftext)) continue
						const pubTime = item.created_utc ? item.created_utc * 1000 : Date.now()
						if (cutoff > 0 && pubTime < cutoff) {
							reachedCutoff = true
							continue
						}
						const subLower = sub.toLowerCase()
						const originTemplates = subToOriginTemplates.get(subLower) ? Array.from(subToOriginTemplates.get(subLower)) : []
						const originSources = Array.from(new Set([`reddit:${subLower}`, ...originTemplates]))
						const art = {
							id: `reddit_${item.id}`,
							url: item.url && item.url.startsWith("http") ? item.url : `https://reddit.com${item.permalink}`,
							title: `[r/${sub}] ${item.title}`,
							content: item.selftext || item.title,
							source: `Reddit (r/${sub})`,
							published_at: pubTime,
							sources: originSources,
							raw_json: item
						}
						if (this.isDuplicate(art, store, batch)) continue
						articles.push(art)
					}
					if (data.data?.after) {
						afterParam = data.data.after
					} else {
						break
					}
				} catch (err) {
					console.error(`[RedditSource] Error fetching r/${sub}:`, err.message)
					if (store?.recordSourceError) store.recordSourceError(`reddit:${sub}`, "Reddit", 0, err.message)
					else if (store?.sourceHealth) store.sourceHealth.recordError(`reddit:${sub}`, "Reddit", 0, err.message)
					break
				}
			}
		}
		return articles
	}
}
