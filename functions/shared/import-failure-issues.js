// functions/shared/import-failure-issues.js
//
// GitHub issues as failure notifications for the RSS import (see
// import-next-review.js). When a checkin can't be imported, an issue is
// opened on the repo - GitHub emails the repo owner about new issues, so
// this doubles as an email alert without needing a separate mail service.
//
// One issue per checkin: each issue carries a hidden marker with the
// checkin's canonical URL, so repeat failures on later runs don't open
// (and email) duplicates. Once the checkin makes it onto the site - via
// the importer or added by hand - the issue is closed automatically.
//
// Issues are labelled import-failed where the token allows it, but are
// found again by the hidden marker, not the label.
//
// Needs GITHUB_TOKEN with Issues read & write on the repo. Every call here
// is best-effort: a GitHub problem is logged but never stops an import.

import { Octokit } from '@octokit/rest';

const REPO = { owner: 'mikestreety', repo: 'ale-house-rock' };
const LABEL = 'import-failed';
const MARKER_PATTERN = /<!-- import-failure: (\S+) -->/;

// Feed titles read "Mike S. is drinking a Some Beer by Some Brewery" -
// keep just the beer and brewery.
function beerName(title) {
	return title.replace(/^.*? is drinking an? /, '');
}

function getApi() {
	if (!process.env.GITHUB_TOKEN) {
		return null;
	}
	return new Octokit({ auth: process.env.GITHUB_TOKEN });
}

/**
 * Open import-failure issues, keyed by checkin canonical URL.
 * Returns an empty Map if GitHub can't be reached.
 *
 * Matched on the hidden marker in the body rather than the label - GitHub
 * silently drops labels the token isn't allowed to create, so the label
 * can't be relied on. If more than one issue is open for the same checkin,
 * the oldest is kept and the rest are closed as duplicates.
 */
export async function getOpenFailureIssues() {
	const issues = new Map();
	const api = getApi();
	if (!api) {
		return issues;
	}

	try {
		const results = await api.paginate(api.issues.listForRepo, {
			...REPO,
			state: 'open',
			sort: 'created',
			direction: 'asc',
			per_page: 100,
		});

		for (const issue of results) {
			const match = !issue.pull_request && (issue.body || '').match(MARKER_PATTERN);
			if (!match) {
				continue;
			}

			const original = issues.get(match[1]);
			if (original) {
				await closeIssue(api, issue, `Duplicate of #${original.number}.`, 'not_planned');
			} else {
				issues.set(match[1], issue);
			}
		}
	} catch (err) {
		console.error('Could not list import-failure issues:', err.message);
	}

	return issues;
}

async function closeIssue(api, issue, comment, reason) {
	try {
		await api.issues.createComment({ ...REPO, issue_number: issue.number, body: comment });
		await api.issues.update({ ...REPO, issue_number: issue.number, state: 'closed', state_reason: reason });
		return true;
	} catch (err) {
		console.error(`Could not close import-failure issue #${issue.number}:`, err.message);
		return false;
	}
}

/**
 * Open an issue for a failed checkin, unless one is already open for it.
 */
export async function reportImportFailure(openIssues, item, message, details) {
	if (openIssues.has(item.link)) {
		return { notified: false, issue: openIssues.get(item.link).html_url };
	}

	const api = getApi();
	if (!api) {
		return { notified: false, error: 'GITHUB_TOKEN is not set' };
	}

	const body = [
		`<!-- import-failure: ${item.link} -->`,
		`The automatic import couldn't add **${beerName(item.title)}** to the site.`,
		'',
		`- **Checkin:** ${item.link}`,
		`- **Checked in:** ${item.pubDate.toISOString()}`,
		`- **Error:** ${message}`,
		'',
		'Fix the checkin on Untappd (e.g. add the missing photo) and the next scheduled import will retry it. ' +
			'This issue closes itself once the beer is on the site. Other checkins keep importing in the meantime.',
		details ? `\n<details><summary>Response</summary>\n\n\`\`\`json\n${details}\n\`\`\`\n</details>` : '',
	].join('\n');

	try {
		const { data } = await api.issues.create({
			...REPO,
			title: `Import failed: ${beerName(item.title)}`,
			body,
			labels: [LABEL],
		});
		openIssues.set(item.link, data);
		return { notified: true, issue: data.html_url };
	} catch (err) {
		console.error('Could not open import-failure issue:', err.message);
		return { notified: false, error: err.message };
	}
}

/**
 * Close the issue for a checkin, if one is open.
 */
export async function resolveImportFailure(openIssues, link, comment) {
	const issue = openIssues.get(link);
	const api = getApi();
	if (!issue || !api) {
		return;
	}

	if (await closeIssue(api, issue, comment, 'completed')) {
		openIssues.delete(link);
	}
}
