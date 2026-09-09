import { BaseSource } from "./base.js"
import { loadSourceConfig } from "../config.js"
import { resolveTopicSources } from "../resolver.js"

const socialConfig = loadSourceConfig("social")
const appName = process.env.APP_NAME || "Sentinel"
const appSlug = appName.toLowerCase().replace(/\s+/g, "_")
export class RedditSource extends BaseSource {
	constructor(userAgent = null) {
		super("Reddit")
		const currentAppName = process.env.APP_NAME || "Sentinel"
		const currentAppSlug = currentAppName.toLowerCase().replace(/\s+/g, "_")
		this.userAgent = userAgent || process.env.REDDIT_USER_AGENT || (socialConfig.reddit && socialConfig.reddit.user_agent) || `${currentAppName}Bot/1.0 (by /u/${currentAppSlug}_bot)`
		this.subreddits = (socialConfig.reddit && socialConfig.reddit.subreddits) || ["wallstreetbets", "stocks", "investing"]
		this.lastSubredditPost = new Map() // sub -> newest fullname (e.g. t3_...)
	}

	async fetchArticles(options = {}) {
		const articles = []
		const leafTopics = options.leafTopics || []
		let subs = options.subreddits || null

		if (!subs) {
			const activeSubs = new Set()
			let hasSubscribedTopic = false
			for (const topic of leafTopics) {
				const sources = resolveTopicSources(topic)
				for (const s of sources) {
					if (typeof s === "string") {
						if (s === "reddit") {
							hasSubscribedTopic = true
							for (const defaultSub of this.subreddits) activeSubs.add(defaultSub)
						} else if (s.startsWith("reddit:")) {
							hasSubscribedTopic = true
							const customSub = s.slice(7).trim()
							if (customSub) activeSubs.add(customSub)
						}
					}
				}
			}
			if (leafTopics.length > 0 && !hasSubscribedTopic) {
				return []
			}
			subs = activeSubs.size > 0 ? Array.from(activeSubs) : this.subreddits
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
					if (notModified || !res || !res.ok) break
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
						const art = {
							id: `reddit_${item.id}`,
							url: item.url && item.url.startsWith("http") ? item.url : `https://reddit.com${item.permalink}`,
							title: `[r/${sub}] ${item.title}`,
							content: item.selftext || item.title,
							source: `Reddit (r/${sub})`,
							published_at: pubTime,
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
					break
				}
			}
		}
		return articles
	}
}
