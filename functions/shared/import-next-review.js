// functions/shared/import-next-review.js
//
// Reads the Untappd RSS feed at UNTAPPD_RSS_URL (must be set as an
// environment variable), finds the oldest checkin in the feed that
// hasn't been added to the site yet (matched by canonical URL against
// app/content/beer/*.md), and hands it off to the existing
// parse-review-url -> untappd -> add-beer pipeline to actually add it.
//
// If a checkin fails, a GitHub issue is opened for it (which emails the
// repo owner), the next checkin in line is tried instead, and the issue
// is closed once that checkin reaches the site - see
// import-failure-issues.js.
//
// Shared between import-next-review (scheduled) and import-next-review-now
// (manual). Takes no parameters - the feed URL is fixed via
// UNTAPPD_RSS_URL, so there's no user-supplied input to authenticate here.
// The ACCESS_TOKEN used to authorise the downstream add-beer commit is
// read server-side from the environment rather than passed in by the
// caller.

import * as cheerio from 'cheerio';
import { jsonResponse } from './json-response.js';
import { getOpenFailureIssues, reportImportFailure, resolveImportFailure } from './import-failure-issues.js';

const SITE_URL = 'https://alehouse.rocks';

// How many checkins to try per run before giving up (each attempt scrapes
// several Untappd pages, so this keeps a run inside the function timeout).
const MAX_ATTEMPTS_PER_RUN = 3;

export async function importNextReview() {
	const feedUrl = process.env.UNTAPPD_RSS_URL;

	if (!feedUrl) {
		return jsonResponse(500, { status: 'error', message: 'UNTAPPD_RSS_URL environment variable is not set' });
	}

	let feedResponse;
	try {
		// Cache-bust with a timestamp query param and explicit no-cache
		// headers - Untappd (or a CDN in front of it) has been seen serving
		// a stale cached copy of the feed otherwise.
		const cacheBustedUrl = new URL(feedUrl);
		cacheBustedUrl.searchParams.set('_', Date.now());

		feedResponse = await fetch(cacheBustedUrl.toString(), {
			headers: {
				'User-Agent':
					'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/137.0.0.0 Safari/537.36',
				'Accept': 'application/rss+xml,application/xml;q=0.9,*/*;q=0.8',
				'Cache-Control': 'no-cache',
				'Pragma': 'no-cache',
			},
		});
	} catch (err) {
		return jsonResponse(502, { status: 'error', message: `Failed to fetch RSS feed: ${err.message}`, feedUrl });
	}

	if (!feedResponse.ok) {
		return jsonResponse(502, {
			status: 'error',
			message: `Untappd RSS feed returned status ${feedResponse.status}`,
			feedUrl,
		});
	}

	const xml = await feedResponse.text();
	const $ = cheerio.load(xml, { xmlMode: true });

	const items = [];
	$('item').each((i, el) => {
		const link = normaliseCheckinLink($(el).find('link').first().text().trim());
		const title = $(el).find('title').first().text().trim();
		const pubDateText = $(el).find('pubDate').first().text().trim();
		const pubDate = pubDateText ? new Date(pubDateText) : null;

		if (link && pubDate && !isNaN(pubDate)) {
			items.push({ link, title, pubDate });
		}
	});

	if (!items.length) {
		return jsonResponse(200, { status: 'ok', message: 'No checkins found in the RSS feed', feedUrl });
	}

	// Work out which of those checkins are already on the site
	let existingCanonicals;
	const aliasesBeers = {};
	try {
		const aliasesResponse = await fetch(`${SITE_URL}/api/aliases.json?_=${Date.now()}`);
		const aliasesData = await aliasesResponse.json();
		for (const [link, url] of Object.entries(aliasesData.beers || {})) {
			const canonical = normaliseCheckinLink(link);
			if (canonical) {
				aliasesBeers[canonical] = url;
			}
		}
		existingCanonicals = new Set(Object.keys(aliasesBeers));
	} catch (err) {
		return jsonResponse(502, { status: 'error', message: `Failed to fetch existing reviews: ${err.message}` });
	}

	// Close the failure issue for anything that has since made it onto
	// the site - imported on a later run, or added by hand.
	const openIssues = await getOpenFailureIssues();
	for (const link of [...openIssues.keys()]) {
		if (existingCanonicals.has(link)) {
			await resolveImportFailure(openIssues, link, `Imported - now on the site: ${SITE_URL}${aliasesBeers[link] || ''}`);
		}
	}

	const newItems = items.filter(item => !existingCanonicals.has(item.link));

	if (!newItems.length) {
		const latest = items.reduce((a, b) => (b.pubDate > a.pubDate ? b : a));

		return jsonResponse(200, {
			status: 'ok',
			message: 'No new reviews to import - everything in the feed is already on the site',
			latestFeedItem: {
				title: latest.title,
				link: latest.link,
				pubDate: latest.pubDate.toISOString(),
			},
		});
	}

	// Oldest first, but checkins that have already failed (and have an
	// open issue) go to the back of the queue - one bad checkin mustn't
	// hold up the ones after it. They're still retried once the fresh
	// ones are through, so fixing one on Untappd gets it imported.
	newItems.sort((a, b) =>
		(openIssues.has(a.link) - openIssues.has(b.link)) || (a.pubDate - b.pubDate)
	);

	// Import at most one review per run, trying the next in line if one
	// fails. Capped so a run stays well inside the function timeout.
	const failures = [];
	for (const item of newItems.slice(0, MAX_ATTEMPTS_PER_RUN)) {
		const result = await importCheckin(item);

		if (result.ok) {
			await resolveImportFailure(openIssues, item.link, 'Imported successfully on retry.');
			return result.response;
		}

		// Committed by an earlier run but the site hasn't rebuilt yet -
		// not a failure, just not visible in aliases.json yet.
		if (result.alreadyExists) {
			continue;
		}

		const notification = await reportImportFailure(openIssues, item, result.message, result.details);
		failures.push({ title: item.title, link: item.link, message: result.message, ...notification });
	}

	return jsonResponse(failures.length ? 502 : 200, {
		status: failures.length ? 'error' : 'ok',
		message: failures.length
			? 'Could not import any reviews this run'
			: 'Nothing imported - remaining checkins are already committed and waiting for a rebuild',
		failures,
	});
}

/**
 * Hand a checkin off to parse-review-url -> untappd -> add-beer
 * server-side (fetch follows the redirect chain internally) rather than
 * returning our own redirect to the caller - a redirect's Location header
 * would expose ACCESS_TOKEN in cleartext to whoever hit this endpoint,
 * and this endpoint deliberately requires no auth of its own.
 */
async function importCheckin(item) {
	const importParams = new URLSearchParams({
		url: item.link,
		token: process.env.ACCESS_TOKEN,
	});

	let addResponse;
	let body;
	try {
		addResponse = await fetch(`${SITE_URL}/.netlify/functions/parse-review-url?${importParams.toString()}`);
		body = await addResponse.text();
	} catch (err) {
		return { ok: false, message: `Import request failed: ${err.message}` };
	}

	const response = {
		statusCode: addResponse.status,
		headers: { 'content-type': addResponse.headers.get('content-type') || 'text/html;charset=UTF-8' },
		body,
	};

	if (addResponse.ok) {
		return { ok: true, response };
	}

	// Errors before the commit come back as JSON with a `message`; a failed
	// commit comes back as add-beer's HTML report.
	let message = `Import returned status ${addResponse.status}`;
	let details = null;
	try {
		const json = JSON.parse(body);
		if (json.message === 'Beer already exists') {
			return { ok: false, alreadyExists: true };
		}
		message = json.message || message;
		details = JSON.stringify(json, null, 2);
	} catch (err) {
		const reportMessage = cheerio.load(body)('.message').first().text().trim();
		if (reportMessage) {
			message = `${message}: ${reportMessage}`;
		}
	}

	return { ok: false, message, details };
}

/**
 * Reduce an Untappd checkin URL down to its canonical form
 * (https://untappd.com/user/USERNAME/checkin/ID), matching the format
 * stored in each beer's `canonical` field. Returns null for anything
 * that isn't a checkin link.
 */
function normaliseCheckinLink(url) {
	if (!url) {
		return null;
	}

	let pathname;
	try {
		pathname = new URL(url).pathname.replace(/\/$/, '');
	} catch (err) {
		return null;
	}

	if (!/^\/user\/[^/]+\/checkin\/\d+$/.test(pathname)) {
		return null;
	}

	return `https://untappd.com${pathname}`;
}
