import { lookup } from "node:dns/promises"
import { isIP } from "node:net"

const DEFAULT_USER_AGENT = `${process.env.APP_NAME || "Topical"}/1.0 (admin@example.com)`
const BINARY_PATH_EXTENSIONS = [".pdf", ".zip", ".xlsx", ".xls", ".csv", ".png", ".jpg", ".jpeg", ".gif", ".webp", ".svg", ".mp3", ".mp4", ".mov", ".avi", ".doc", ".docx", ".ppt", ".pptx"]
const BLOCKED_BOT_SHELL_PATTERNS = [
	/<title[^>]*>\s*Just a moment\.\.\.\s*<\/title>/i,
	/Attention Required!\s*\|\s*Cloudflare/i,
	/Enable JavaScript and cookies to continue/i,
	/Checking if the site connection is secure/i,
	/Please verify you are a human/i
]

const NAMED_HTML_ENTITIES = {
	lt: "<",
	gt: ">",
	quot: "\"",
	apos: "'",
	nbsp: " ",
	ndash: "–",
	mdash: "—",
	lsquo: "’",
	rsquo: "’",
	ldquo: "“",
	rdquo: "”",
	hellip: "…",
	bull: "•",
	copy: "©",
	reg: "®",
	trade: "™",
	deg: "°"
}
const NAMED_ENTITY_REGEX = new RegExp(`&(${Object.keys(NAMED_HTML_ENTITIES).join("|")});`, "gi")

export function decodeHtmlEntities(raw) {
	if (!raw || typeof raw !== "string") return ""
	return raw
		.replace(/&amp;/gi, "&")
		.replace(/&#39;/g, "'")
		.replace(NAMED_ENTITY_REGEX, function(_, name) {
			return NAMED_HTML_ENTITIES[name.toLowerCase()] || " "
		})
		.replace(/&#x([0-9a-f]+);/gi, function(_, hex) {
			const code = parseInt(hex, 16)
			return (code > 0 && code <= 0x10ffff) ? String.fromCodePoint(code) : " "
		})
		.replace(/&#(\d+);/g, function(_, dec) {
			const code = parseInt(dec, 10)
			return (code > 0 && code <= 0x10ffff) ? String.fromCodePoint(code) : " "
		})
}

export function stripCdata(raw) {
	if (!raw || typeof raw !== "string") return ""
	return raw.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/gi, "$1").trim()
}

const RSS_BOILERPLATE_PREFIX_REGEX = /^(?:for questions about this article or underlying research,\s*email\s+\S+|today['\u2019]s big story:\s*[^.!?\n]+[.!?]?)\s*/i
const RSS_BOILERPLATE_SUFFIX_REGEX = /\s*(?:the post\s+.+?\s+appeared first on\s+.+?|the post\s+.+?\s+first appeared on\s+.+?|continue to\s+[^.!?\n]{1,40}\s+to read the full story(?:\u2026|\.{3})?|continue reading(?:\s+on\s+[^.!?\n]{1,40})?(?:\u2026|\.{3}))\s*\.?\s*$/i

const PAYWALL_CUTOFF_PATTERNS = [
	/\bkeep reading this article with\b/i,
	/\bsubscribe to continue reading\b/i,
	/\balready a subscriber\?\s*(?:sign|log)\s*in\b/i,
	/\balready have an account\?\s*(?:sign|log)\s*in\b/i,
	/\bthis article is (?:exclusive|for)\s+(?:to\s+)?[^\n.]{0,40}subscribers\b/i,
	/\bunlock this article\b/i,
	/\bto read the rest of this story\s+subscribe\b/i,
	/\bcreate a free account to continue\b/i,
	/\bsign in to read the full\b/i
]

const TRAILING_PROMO_CUTOFF_PATTERNS = [
	/\bwhere to invest \$1,000 right now\b/i,
	/\bterms and privacy policy\s+privacy dashboard\b/i
]

export function cleanHtmlText(raw) {
	if (!raw || typeof raw !== "string") return ""
	let text = stripCdata(raw)
		.replace(/<style[\s\S]*?<\/style>/gi, " ")
		.replace(/<script[\s\S]*?<\/script>/gi, " ")
		.replace(/<!--[\s\S]*?-->/g, " ")
	text = decodeHtmlEntities(text)
	text = text.replace(/https?:\/\/[^\s"'>]+/g, " ")
	text = text.replace(/<[^>]+>/g, " ")
	text = text.replace(/\s+/g, " ").trim()
	text = text.replace(RSS_BOILERPLATE_PREFIX_REGEX, "").replace(RSS_BOILERPLATE_SUFFIX_REGEX, "").trim()
	return text
}

export function isGoogleNewsUrl(rawUrl) {
	if (!rawUrl || typeof rawUrl !== "string") return false
	return /news\.google\.com/i.test(rawUrl) || /google\.com\/rss/i.test(rawUrl)
}

function isBlockedIpv4(ip) {
	const parts = ip.split(".").map(Number)
	if (parts.length !== 4 || parts.some(function(n) { return !Number.isInteger(n) || n < 0 || n > 255 })) return true
	const [b0, b1] = parts
	if (b0 === 0 || b0 === 10 || b0 === 127) return true
	if (b0 === 100 && b1 >= 64 && b1 <= 127) return true
	if (b0 === 169 && b1 === 254) return true
	if (b0 === 172 && b1 >= 16 && b1 <= 31) return true
	if (b0 === 192 && b1 === 168) return true
	if (b0 === 192 && b1 === 0 && parts[2] === 0) return true
	if (b0 === 198 && (b1 === 18 || b1 === 19)) return true
	if (b0 >= 224) return true
	return false
}

export function isBlockedIp(rawIp) {
	if (!rawIp || typeof rawIp !== "string") return true
	const ip = rawIp.trim().toLowerCase().replace(/^\[|\]$/g, "").split("%")[0]
	const ipVer = isIP(ip)
	if (ipVer === 4) return isBlockedIpv4(ip)
	if (ipVer !== 6) return false
	if (ip === "::" || ip === "::1") return true
	const v4DottedMatch = /^::ffff:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/.exec(ip)
	if (v4DottedMatch) return isBlockedIpv4(v4DottedMatch[1])
	const v4HexMatch = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(ip)
	if (v4HexMatch) {
		const hi = parseInt(v4HexMatch[1], 16)
		const lo = parseInt(v4HexMatch[2], 16)
		const dotted = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`
		return isBlockedIpv4(dotted)
	}
	const firstHex = parseInt(ip.split(":")[0] || "0", 16)
	if ((firstHex & 0xfe00) === 0xfc00) return true
	if ((firstHex & 0xffc0) === 0xfe80) return true
	if ((firstHex & 0xff00) === 0xff00) return true
	return false
}

export async function isSafePublicHttpUrl(rawUrl, options = {}) {
	if (!rawUrl || typeof rawUrl !== "string") return false
	let parsed
	try {
		parsed = new URL(rawUrl.trim())
	} catch {
		return false
	}
	if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false
	const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "")
	if (!host) return false
	if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal")) return false
	if (isIP(host)) return !isBlockedIp(host)
	if (options.resolveDns !== false) {
		try {
			const resolved = await lookup(host, { all: true, verbatim: true })
			if (Array.isArray(resolved) && resolved.some(function(entry) { return isBlockedIp(entry?.address) })) {
				return false
			}
		} catch {
		}
	}
	return true
}

function stripChromeAndTags(htmlFragment) {
	const cleaned = String(htmlFragment || "")
		.replace(/<head[\s\S]*?<\/head>/gi, " ")
		.replace(/<style[\s\S]*?<\/style>/gi, " ")
		.replace(/<script[\s\S]*?<\/script>/gi, " ")
		.replace(/<noscript[\s\S]*?<\/noscript>/gi, " ")
		.replace(/<svg[\s\S]*?<\/svg>/gi, " ")
		.replace(/<nav[\s\S]*?<\/nav>/gi, " ")
		.replace(/<header[\s\S]*?<\/header>/gi, " ")
		.replace(/<footer[\s\S]*?<\/footer>/gi, " ")
		.replace(/<aside[\s\S]*?<\/aside>/gi, " ")
		.replace(/<form[\s\S]*?<\/form>/gi, " ")
		.replace(/<!--[\s\S]*?-->/g, " ")
		.replace(/<[^>]+>/g, " ")
	return decodeHtmlEntities(cleaned).replace(/\s+/g, " ").trim()
}

function extractBalancedElementInner(html, openTagRegex, tagName) {
	const openMatch = openTagRegex.exec(html)
	if (!openMatch) return ""
	const contentStart = openMatch.index + openMatch[0].length
	const tagScan = new RegExp(`</?${tagName}(?:\\s[^>]*)?>`, "gi")
	tagScan.lastIndex = contentStart
	let depth = 1
	let m
	while ((m = tagScan.exec(html)) !== null) {
		const token = m[0]
		if (token.startsWith("</")) {
			depth--
			if (depth === 0) return html.slice(contentStart, m.index)
		} else if (!token.endsWith("/>")) {
			depth++
		}
	}
	return html.slice(contentStart)
}

function findArticleBodyInJsonLd(node) {
	if (!node || typeof node !== "object") return ""
	if (Array.isArray(node)) {
		for (const item of node) {
			const found = findArticleBodyInJsonLd(item)
			if (found) return found
		}
		return ""
	}
	if (typeof node.articleBody === "string" && node.articleBody.trim().length >= 120) {
		return decodeHtmlEntities(node.articleBody).replace(/\s+/g, " ").trim()
	}
	if (Array.isArray(node["@graph"])) {
		return findArticleBodyInJsonLd(node["@graph"])
	}
	return ""
}

function extractJsonLdArticleBody(rawHtml) {
	const ldRegex = /<script[^>]+type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi
	let match
	while ((match = ldRegex.exec(rawHtml)) !== null) {
		try {
			const parsed = JSON.parse(stripCdata(match[1]))
			const body = findArticleBodyInJsonLd(parsed)
			if (body) return body
		} catch {
		}
	}
	return ""
}

function extractDenseParagraphText(rawHtml) {
	const stripped = String(rawHtml || "")
		.replace(/<head[\s\S]*?<\/head>/gi, " ")
		.replace(/<style[\s\S]*?<\/style>/gi, " ")
		.replace(/<script[\s\S]*?<\/script>/gi, " ")
		.replace(/<noscript[\s\S]*?<\/noscript>/gi, " ")
		.replace(/<svg[\s\S]*?<\/svg>/gi, " ")
		.replace(/<nav[\s\S]*?<\/nav>/gi, " ")
		.replace(/<header[\s\S]*?<\/header>/gi, " ")
		.replace(/<footer[\s\S]*?<\/footer>/gi, " ")
		.replace(/<aside[\s\S]*?<\/aside>/gi, " ")
		.replace(/<form[\s\S]*?<\/form>/gi, " ")
		.replace(/<!--[\s\S]*?-->/g, " ")
	const paragraphs = []
	const pRegex = /<p(?:\s[^>]*)?>([\s\S]*?)<\/p>/gi
	let match
	while ((match = pRegex.exec(stripped)) !== null) {
		const pText = decodeHtmlEntities(match[1].replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim()
		if (pText.length < 40) continue
		if (/^(?:all rights reserved|©|copyright\s+\d{4}|subscribe\s+to\s+continue|sign\s+up\s+for\s+our)/i.test(pText)) continue
		paragraphs.push(pText)
	}
	const combined = paragraphs.join(" ").trim()
	return combined.length >= 200 ? combined : ""
}

function sliceFomcMinutesText(text, maxChars) {
	const policyIdx = text.search(/(?:Policymakers(?:'|\u2019)?\s+Discussion\s+of\s+Current\s+Conditions|Participants(?:'|\u2019)?\s+Views\s+on\s+Current\s+Conditions|Committee\s+Policy\s+Action)/i)
	if (policyIdx < 0) return text.slice(0, maxChars).trim()
	const tail = text.slice(policyIdx).trim()
	if (tail.length <= maxChars) return tail
	const actionIdx = tail.search(/Committee\s+Policy\s+Actions?/i)
	if (actionIdx > 0 && actionIdx > maxChars - 1800) {
		const tailBudget = 1900
		const leadBudget = Math.max(1000, maxChars - tailBudget - 4)
		return `${tail.slice(0, leadBudget).trim()}\n\n${tail.slice(Math.max(leadBudget, actionIdx - 1100), actionIdx + 800).trim()}`.slice(0, maxChars).trim()
	}
	return tail.slice(0, maxChars).trim()
}

function isTruncatedTeaser(text) {
	return /(?:\[\u2026\]|\[\.{3}\]|&hellip;|\u2026|\.\.\.)\s*$/.test(text || "")
}

function trimAtFirstPattern(text, patterns) {
	let cutIdx = -1
	for (const re of patterns) {
		const m = re.exec(text)
		if (m && (cutIdx < 0 || m.index < cutIdx)) {
			cutIdx = m.index
		}
	}
	return cutIdx >= 0 ? { text: text.slice(0, cutIdx).trim(), cut: true } : { text, cut: false }
}

function sanitizeExtractedCandidate(rawText, isFomcMinutes = false) {
	if (!rawText) return { text: "", paywallCut: false }
	const paywallTrimmed = trimAtFirstPattern(rawText, PAYWALL_CUTOFF_PATTERNS)
	if (paywallTrimmed.cut) {
		const lead = paywallTrimmed.text
		const endsClean = /[.!?"\u201d\u2019)]$/.test(lead)
		if (lead.length < 350 || !endsClean) return { text: "", paywallCut: true }
	}
	const promoTrimmed = trimAtFirstPattern(paywallTrimmed.text, TRAILING_PROMO_CUTOFF_PATTERNS)
	const cleaned = promoTrimmed.text.replace(RSS_BOILERPLATE_SUFFIX_REGEX, "").trim()
	if (!cleaned) return { text: "", paywallCut: paywallTrimmed.cut }
	if (!isFomcMinutes && cleaned.length < 120) return { text: "", paywallCut: paywallTrimmed.cut }
	return { text: cleaned, paywallCut: paywallTrimmed.cut }
}

export function extractArticleText(rawHtml, maxChars = 6000, options = {}) {
	if (!rawHtml || typeof rawHtml !== "string") return ""
	if (rawHtml.length < 30000 && BLOCKED_BOT_SHELL_PATTERNS.some(function(re) { return re.test(rawHtml) })) {
		return ""
	}
	const isFomcMinutes = Boolean(options.isFomcMinutes)
	const rawLdBody = !isFomcMinutes ? extractJsonLdArticleBody(rawHtml) : ""
	const ldSanitized = sanitizeExtractedCandidate(rawLdBody, isFomcMinutes)
	const ldBody = ldSanitized.text
	if (ldBody && ldBody.length >= 1200 && !isTruncatedTeaser(ldBody)) {
		return ldBody.slice(0, maxChars).trim()
	}
	const containerCandidates = [
		[/<div[^>]+id=["']article["'][^>]*>/i, "div"],
		[/<div[^>]+class=["'][^"']*normalnews[^"']*["'][^>]*>/i, "div"],
		[/<div[^>]+class=["'][^"']*main_col[^"']*["'][^>]*>/i, "div"],
		[/<div[^>]+itemprop=["']articleBody["'][^>]*>/i, "div"],
		[/<div[^>]+class=["'][^"']*(?:^|[\s"'])(?:entry-content|post-content|post-body|article-content|article-body|article__body|story-body|story-content|pmc-paywall)(?:$|[\s"'])[^"']*["'][^>]*>/i, "div"],
		[/<article(?![^>]+class=["'][^"']*\b(?:card|teaser|promo|related|widget|item)\b)[^>]*>/i, "article"],
		[/<main[^>]*>/i, "main"]
	]
	let text = ""
	let hitPaywall = ldSanitized.paywallCut
	for (const [openRe, tagName] of containerCandidates) {
		const innerHtml = extractBalancedElementInner(rawHtml, openRe, tagName)
		if (!innerHtml) continue
		const sanitized = sanitizeExtractedCandidate(stripChromeAndTags(innerHtml), isFomcMinutes)
		if (sanitized.paywallCut) hitPaywall = true
		const cleaned = sanitized.text
		if (!cleaned) continue
		if (cleaned.length >= 120 || (isFomcMinutes && cleaned.length > 0)) {
			text = cleaned
			break
		}
		if (!text) text = cleaned
	}
	if (!hitPaywall && (!text || text.length < 120)) {
		const denseSanitized = sanitizeExtractedCandidate(extractDenseParagraphText(rawHtml), isFomcMinutes)
		if (denseSanitized.text && denseSanitized.text.length > text.length) text = denseSanitized.text
	}
	if (ldBody && ((ldBody.length > text.length && !isTruncatedTeaser(ldBody)) || !text)) {
		text = ldBody
	}
	if (!text) return ""
	if (isFomcMinutes) return sliceFomcMinutesText(text, maxChars)
	return text.slice(0, maxChars).trim()
}

async function readBoundedText(res, maxBytes) {
	if (!res) return ""
	if (!res.body || typeof res.body.getReader !== "function") {
		const raw = await res.text()
		return raw && raw.length > maxBytes ? raw.slice(0, maxBytes) : (raw || "")
	}
	const reader = res.body.getReader()
	const chunks = []
	let total = 0
	try {
		while (total < maxBytes) {
			const { done, value } = await reader.read()
			if (done || !value) break
			const remaining = maxBytes - total
			const slice = value.byteLength > remaining ? value.subarray(0, remaining) : value
			chunks.push(slice)
			total += slice.byteLength
			if (total >= maxBytes) {
				await reader.cancel().catch(function() {})
				break
			}
		}
	} finally {
		reader.releaseLock?.()
	}
	return Buffer.concat(chunks).toString("utf8")
}

async function fetchSafeHtml(articleUrl, options = {}) {
	const fetchImpl = options.fetchImpl || globalThis.fetch
	if (typeof fetchImpl !== "function") return null
	const maxRedirects = typeof options.maxRedirects === "number" ? options.maxRedirects : 4
	const maxBytes = typeof options.maxBytes === "number" ? options.maxBytes : (2 * 1024 * 1024)
	const timeoutMs = typeof options.timeoutMs === "number" ? options.timeoutMs : 10000
	const headers = {
		"User-Agent": options.userAgent || DEFAULT_USER_AGENT,
		"Accept": "text/html,application/xhtml+xml,text/plain"
	}
	let currentUrl = articleUrl
	for (let hop = 0; hop <= maxRedirects; hop++) {
		const safe = await isSafePublicHttpUrl(currentUrl, { resolveDns: options.resolveDns })
		if (!safe) return null
		let pathnameLower = ""
		try {
			pathnameLower = new URL(currentUrl).pathname.toLowerCase()
		} catch {
			return null
		}
		if (BINARY_PATH_EXTENSIONS.some(function(ext) { return pathnameLower.endsWith(ext) })) return null
		const res = await fetchImpl(currentUrl, {
			headers,
			redirect: "manual",
			signal: AbortSignal.timeout(timeoutMs)
		})
		if (!res) return null
		if (res.status >= 300 && res.status < 400) {
			const loc = res.headers?.get?.("location")
			if (res.body) await res.arrayBuffer().catch(function() {})
			if (!loc || hop === maxRedirects) return null
			try {
				currentUrl = new URL(loc, currentUrl).toString()
			} catch {
				return null
			}
			continue
		}
		if (!res.ok) {
			if (res.body) await res.arrayBuffer().catch(function() {})
			return null
		}
		const contentType = (res.headers?.get?.("content-type") || "").toLowerCase()
		if (contentType.includes("application/pdf") || contentType.includes("application/octet-stream") || contentType.startsWith("image/") || contentType.startsWith("audio/") || contentType.startsWith("video/")) {
			if (res.body) await res.arrayBuffer().catch(function() {})
			return null
		}
		const html = await readBoundedText(res, maxBytes)
		return html ? { html, finalUrl: currentUrl } : null
	}
	return null
}

export async function fetchArticleText(articleUrl, options = {}) {
	if (!articleUrl || typeof articleUrl !== "string") return ""
	if (isGoogleNewsUrl(articleUrl)) return ""
	const maxChars = typeof options.maxChars === "number" ? options.maxChars : 6000
	try {
		const page = await fetchSafeHtml(articleUrl, options)
		if (!page || !page.html) return ""
		if (/federalreserve\.gov/i.test(page.finalUrl)) {
			const minutesHrefMatch = /href=["']([^"']*\/monetarypolicy\/fomcminutes\d{8}\.htm)["']/i.exec(page.html)
			if (minutesHrefMatch) {
				try {
					const minutesUrl = new URL(minutesHrefMatch[1], page.finalUrl).toString()
					if (new URL(minutesUrl).origin === new URL(page.finalUrl).origin) {
						const minPage = await fetchSafeHtml(minutesUrl, options)
						if (minPage?.html) {
							const minText = extractArticleText(minPage.html, Math.max(maxChars, 3500), { isFomcMinutes: true })
							if (minText) return minText
						}
					}
				} catch {
				}
			}
		}
		return extractArticleText(page.html, maxChars, {
			isFomcMinutes: /fomcminutes/i.test(page.finalUrl)
		})
	} catch (err) {
		console.warn(`[ArticleText] Fetch skipped for [${articleUrl}]: ${err.message}`)
		return ""
	}
}
