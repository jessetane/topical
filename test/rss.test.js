import test from "node:test"
import assert from "node:assert/strict"
import { RssSource } from "../sources/rss.js"

test("RssSource parses XML items correctly", function() {
	const source = new RssSource()
	const xml = `
		<rss version="2.0">
			<channel>
				<title>Test Feed</title>
				<item>
					<title><![CDATA[Albertsons Companies Pushes for Fall Free Flu Immunizations]]></title>
					<link>https://example.com/article/123</link>
					<pubDate>Wed, 12 Aug 2026 12:00:00 GMT</pubDate>
					<description>Albertsons announced its fall immunization campaign today.</description>
					<source>Business Wire</source>
				</item>
			</channel>
		</rss>
	`

	const parsed = source.parseXml(xml)
	assert.equal(parsed.length, 1)
	assert.equal(parsed[0].title, "Albertsons Companies Pushes for Fall Free Flu Immunizations")
	assert.equal(parsed[0].url, "https://example.com/article/123")
	assert.equal(parsed[0].source, "Business Wire")
	assert.equal(typeof parsed[0].publishedAt, "number")
})

test("RssSource strips HTML tags and Google News URL links from descriptions", function() {
	const source = new RssSource()
	const xml = `
		<rss version="2.0">
			<channel>
				<item>
					<title><![CDATA[Amazon plans robotic sorting facility in Norwich - fox61.com]]></title>
					<link>https://news.google.com/rss/articles/12345</link>
					<pubDate>Wed, 18 Aug 2026 23:21:36 GMT</pubDate>
					<description>&lt;a href="https://news.google.com/rss/articles/12345" target="_blank"&gt;Amazon plans robotic sorting facility in Norwich&lt;/a&gt;&amp;nbsp;&amp;nbsp;&lt;font color="#6f6f6f"&gt;fox61.com&lt;/font&gt;</description>
					<source>fox61.com</source>
				</item>
			</channel>
		</rss>
	`

	const parsed = source.parseXml(xml)
	assert.equal(parsed.length, 1)
	assert.equal(parsed[0].title, "Amazon plans robotic sorting facility in Norwich - fox61.com")
	assert.equal(parsed[0].description, "Amazon plans robotic sorting facility in Norwich fox61.com")
	assert.equal(parsed[0].description.includes("google.com"), false)
	assert.equal(parsed[0].description.includes("<a"), false)
})

test("RssSource isLowContent filters out one-liners and headline duplicate stubs", function() {
	const source = new RssSource()

	// 1. One-liner MarketBeat stub (content is identical to title, < 25 words)
	const marketBeatStub = {
		title: "Cidel Asset Management Inc. Grows Stock Position in Meta Platforms, Inc. $META - MarketBeat",
		description: "Cidel Asset Management Inc. Grows Stock Position in Meta Platforms, Inc. $META MarketBeat"
	}
	assert.equal(source.isLowContent(marketBeatStub), true)

	// 2. Empty description stub
	const emptyDescStub = {
		title: "180 Wealth Advisors LLC Trims Stock Position in Apple Inc. $AAPL",
		description: ""
	}
	assert.equal(source.isLowContent(emptyDescStub), true)

	// 3. Short fragment under minWords (< 15 words)
	const shortStub = {
		title: "Tech update",
		description: "Some quick brief note about trading today."
	}
	assert.equal(source.isLowContent(shortStub), true)

	// 4. Real article with substantive description
	const realArticle = {
		title: "Federal Reserve Signals Potential Interest Rate Cut in September",
		description: "Federal Reserve officials indicated during today's monetary policy symposium that easing inflationary pressures and softening labor market conditions may warrant an initial benchmark rate reduction at the upcoming FOMC meeting."
	}
	assert.equal(source.isLowContent(realArticle), false)
})

test("BaseScorer safeParseJson handles markdown fences, preamble, and raw JSON", async function() {
	const { BaseScorer } = await import("../scorers/base.js")
	const scorer = new BaseScorer("TestScorer")

	const raw = '{"score": 0.5, "confidence": 0.8}'
	assert.deepEqual(scorer.safeParseJson(raw), { score: 0.5, confidence: 0.8 })

	const fenced = '```json\n{"score": -0.2, "confidence": 0.9}\n```'
	assert.deepEqual(scorer.safeParseJson(fenced), { score: -0.2, confidence: 0.9 })

	const withPreamble = 'Here is the JSON evaluation you requested:\n{"score": 0.0, "confidence": 0.6}\nHope this helps!'
	assert.deepEqual(scorer.safeParseJson(withPreamble), { score: 0.0, confidence: 0.6 })
})

test("BaseScorer prompt cleanly omits trajectory to prevent model bias and echoing", async function() {
	const { BaseScorer } = await import("../scorers/base.js")
	const scorer = new BaseScorer("TestScorer")

	const { prompt } = scorer.buildScoringPrompt("AMZN", {
		score: 0.1,
		confidence: 0.8,
		thesis_summary: "Amazon cloud growth steady",
		top_drivers: ["AWS expansion"]
	}, {
		source: "Reuters",
		title: "Amazon Announces New Logistics Hub",
		published_at: Date.now(),
		content: "Amazon announced a new 500,000 sq ft logistics facility to expand Prime delivery operations."
	}, {
		topic: { id: "AMZN", name: "Amazon.com Inc.", type: "EQUITY" },
		recentLogs: [
			{
				created_at: Date.now() - 3600000,
				score_delta: 0.2,
				article_source: "Bloomberg",
				article_title: "Prior Bullish Report",
				reason: "Polluting reason text explaining Hertz or irrelevant detail that should not be in prompt."
			}
		]
	})

	assert.ok(!prompt.includes("Recent Sentiment Trajectory"))
	assert.ok(!prompt.includes("Polluting reason text explaining Hertz"))
	assert.ok(prompt.includes("Amazon cloud growth steady"))
})

test("BaseScorer calculateSignificance and validateOutput derive significance deterministically", async function() {
	const { BaseScorer, calculateSignificance } = await import("../scorers/base.js")
	const { Significance } = await import("../types.js")

	assert.equal(calculateSignificance(0.0), Significance.LOW)
	assert.equal(calculateSignificance(0.02), Significance.LOW)
	assert.equal(calculateSignificance(0.08), Significance.MODERATE)
	assert.equal(calculateSignificance(-0.15), Significance.MAJOR)
	assert.equal(calculateSignificance(0.30), Significance.CRITICAL)

	const scorer = new BaseScorer("TestScorer")

	// LLM output omitting significance is automatically populated
	const llmOutput = {
		score_delta: 0.16,
		confidence: 0.85,
		reason: "Solid earnings beat"
	}
	assert.ok(scorer.validateOutput(llmOutput))
	assert.equal(llmOutput.significance, Significance.MAJOR)
})



