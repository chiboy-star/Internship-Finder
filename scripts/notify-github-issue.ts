import * as fs from 'fs';
import * as path from 'path';

interface AlertItem {
  id: string;
  company: string;
  careers_url: string;
  matching_text: string;
  job_url: string;
  detected_at: string;
  status: string;
}

interface BaselineLink {
  company: string;
  text: string;
  url: string;
  link_type: 'detail page' | 'form' | 'mailto';
}

interface ListingItem {
  id: string;
  company: string;
  title: string;
  location: string;
  apply_url: string;
  source_url: string;
  evidence?: {
    nigeria_eligibility_quote?: string | null;
    work_mode_quote?: string | null;
  };
  eligibility_note?: string;
}

interface NotificationState {
  baseline_sent: boolean;
  last_notified_at: string | null;
  sent_listing_ids: string[];
  sent_check_ids: string[];
  sent_alert_ids: string[];
}

const DATA_DIR = path.join(process.cwd(), 'data');
const LISTINGS_FILE = path.join(DATA_DIR, 'listings.json');
const CHECK_ELIGIBILITY_FILE = path.join(DATA_DIR, 'check_eligibility.json');
const ALERTS_FILE = path.join(DATA_DIR, 'alerts.json');
const BASELINE_FILE = path.join(DATA_DIR, 'watcher_baseline.json');
const META_FILE = path.join(DATA_DIR, 'meta.json');
const STATE_FILE = path.join(DATA_DIR, 'last_notified.json');
const NOTIFY_USERNAME = 'chiboy-star';

function loadJson<T>(filePath: string, fallback: T): T {
  try {
    if (fs.existsSync(filePath)) return JSON.parse(fs.readFileSync(filePath, 'utf-8'));
  } catch {}
  return fallback;
}

function saveJson(filePath: string, data: any) {
  fs.writeFileSync(filePath, JSON.stringify(data, null, 2), 'utf-8');
}

export async function runGitHubIssueNotification() {
  const githubToken = process.env.GITHUB_TOKEN;
  const githubRepo = process.env.GITHUB_REPOSITORY;
  const sendTestIssue = process.env.SEND_TEST_ISSUE === 'true';

  // Optional manual test issue triggered ONLY via workflow_dispatch input send_test_issue=true
  if (sendTestIssue) {
    const testTitle = '[TEST] Internship Finder Alert Verification';
    const testBody =
      `@${NOTIFY_USERNAME}\n\n` +
      `## 🧪 Test Alert Issue (Workflow Dispatch Verification)\n\n` +
      `This is a **clearly labelled test issue** triggered manually via \`workflow_dispatch\` (\`send_test_issue: true\`) at \`${new Date().toISOString()}\`.\n\n` +
      `If you received an email from GitHub for this issue, your zero-cost notification channel using \`GITHUB_TOKEN\` is working. You can safely close this issue.`;

    if (!githubToken || !githubRepo) {
      console.log(`[DRY-RUN] send_test_issue=true (GITHUB_TOKEN not set locally — skipping live GitHub API call).`);
      console.log(`[DRY-RUN] Would create test issue "${testTitle}" assigned to ${NOTIFY_USERNAME}.`);
      return;
    }

    const res = await fetch(`https://api.github.com/repos/${githubRepo}/issues`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${githubToken}`,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'InternshipFinder/2.0',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        title: testTitle,
        body: testBody,
        labels: ['test-alert'],
        assignees: [NOTIFY_USERNAME],
      }),
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) throw new Error(`Failed to create test issue: ${res.status} ${await res.text()}`);
    const created = (await res.json()) as { number: number; html_url: string };
    console.log(`✅ Created test GitHub Issue #${created.number}: ${created.html_url}`);
    return;
  }

  const listings = loadJson<ListingItem[]>(LISTINGS_FILE, []);
  const checkEligibility = loadJson<ListingItem[]>(CHECK_ELIGIBILITY_FILE, []);
  const alerts = loadJson<AlertItem[]>(ALERTS_FILE, []);
  const baselineData = loadJson<{ captured_at?: string; links?: BaselineLink[] }>(BASELINE_FILE, {});
  const meta = loadJson<any>(META_FILE, {});
  const staleBoardWarning: string | null =
    meta?.stale_board_count > 2
      ? meta.stale_board_warning || `WARNING: ${meta.stale_board_count} ATS boards were stale/failed on this run (threshold is max 2).`
      : null;
  const state = loadJson<NotificationState>(STATE_FILE, {
    baseline_sent: false,
    last_notified_at: null,
    sent_listing_ids: [],
    sent_check_ids: [],
    sent_alert_ids: [],
  });

  const sentListings = new Set(state.sent_listing_ids);
  const sentChecks = new Set(state.sent_check_ids);
  const sentAlerts = new Set(state.sent_alert_ids);

  const newListings = listings.filter((l) => !sentListings.has(l.id));
  const newChecks = checkEligibility.filter((l) => !sentChecks.has(l.id));
  const newAlerts = alerts.filter((a) => !sentAlerts.has(a.id));

  const isBaseline = !state.baseline_sent;
  const hasNewItems = newListings.length > 0 || newChecks.length > 0 || newAlerts.length > 0 || Boolean(staleBoardWarning);

  if (!isBaseline && !hasNewItems) {
    console.log('ℹ️ Baseline already sent and no new listings or watcher diff alerts detected. Skipping GitHub Issue post.');
    return;
  }

  const timestamp = new Date().toISOString().replace('T', ' ').substring(0, 19) + ' UTC';
  let body = `@${NOTIFY_USERNAME}\n\n`;
  body += isBaseline
    ? `## 📋 Internship Finder — Baseline Summary\n\n`
    : `## 🔔 New Internship Matches & Watcher Alerts\n\n`;
  if (staleBoardWarning) {
    body += `> ⚠️ **${staleBoardWarning}**\n\n`;
  }
  body += `**Timestamp:** \`${timestamp}\`  \n\n`;
  body += `| Metric | New This Run | Total Active |\n`;
  body += `| :--- | :---: | :---: |\n`;
  body += `| **Verified Listings** | **${newListings.length}** | ${listings.length} |\n`;
  body += `| **Check Eligibility** | **${newChecks.length}** | ${checkEligibility.length} |\n`;
  body += `| **New Watcher Diff Alerts** | **${newAlerts.length}** | ${alerts.length} |\n\n`;

  if (isBaseline && baselineData.links && baselineData.links.length > 0) {
    body += `### 👁️ Watcher Baseline — Currently Visible Internship/SIWES Links (${baselineData.links.length})\n`;
    body += `*Shown once in this baseline summary; future runs will only alert on links that are new since this baseline.*\n\n`;
    for (const b of baselineData.links) {
      body += `- **${b.company}** (\`${b.link_type}\`): [${b.text}](${b.url})\n`;
    }
    body += `\n`;
  }

  if (newListings.length > 0) {
    body += `### 🎯 New Verified Matches (${newListings.length})\n\n`;
    for (const item of newListings) {
      body += `- **${item.company}** — [${item.title}](${item.apply_url}) (${item.location})\n`;
      if (item.evidence?.nigeria_eligibility_quote) {
        body += `  > "${item.evidence.nigeria_eligibility_quote}"\n`;
      }
    }
    body += `\n`;
  }

  if (newAlerts.length > 0) {
    body += `### 🚨 New Careers-Page Watcher Alerts (${newAlerts.length})\n\n`;
    for (const alert of newAlerts) {
      body += `- **${alert.company}**: [${alert.matching_text}](${alert.job_url})\n`;
    }
    body += `\n`;
  }

  if (newChecks.length > 0) {
    body += `### 🔍 New Check Eligibility Roles (${newChecks.length})\n\n`;
    for (const item of newChecks.slice(0, 10)) {
      body += `- **${item.company}** — [${item.title}](${item.apply_url}) (${item.eligibility_note || 'verify eligibility'})\n`;
    }
    body += `\n`;
  }

  body += `---\n*Posted via built-in \`GITHUB_TOKEN\`. Only posts on baseline or when new items appear.*`;

  const ISSUE_TITLE = 'New internship matches';

  if (!githubToken || !githubRepo) {
    console.log(`[DRY-RUN] Mode: ${isBaseline ? 'BASELINE SUMMARY' : 'NEW ITEMS UPDATE'}`);
    console.log(`[DRY-RUN] Would post to "${ISSUE_TITLE}" (${newListings.length} new verified, ${newChecks.length} new check_elig, ${newAlerts.length} new alerts).`);
  } else {
    const headers = {
      Authorization: `Bearer ${githubToken}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'InternshipFinder/2.0',
    };

    const searchRes = await fetch(`https://api.github.com/repos/${githubRepo}/issues?state=open&per_page=50`, {
      headers,
      signal: AbortSignal.timeout(15000),
    });
    if (!searchRes.ok) throw new Error(`Failed to list issues: ${searchRes.status}`);
    const issues = (await searchRes.json()) as Array<{ number: number; title: string }>;
    const existingIssue = issues.find((i) => i.title.trim().toLowerCase() === ISSUE_TITLE.toLowerCase());

    if (existingIssue) {
      const commentRes = await fetch(`https://api.github.com/repos/${githubRepo}/issues/${existingIssue.number}/comments`, {
        method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({ body }),
        signal: AbortSignal.timeout(15000),
      });
      if (!commentRes.ok) throw new Error(`Failed to post comment: ${commentRes.status}`);
      console.log(`✅ Posted update comment to GitHub Issue #${existingIssue.number}`);
    } else {
      const createRes = await fetch(`https://api.github.com/repos/${githubRepo}/issues`, {
        method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title: ISSUE_TITLE,
          body,
          labels: ['internship-alerts'],
          assignees: [NOTIFY_USERNAME],
        }),
        signal: AbortSignal.timeout(15000),
      });
      if (!createRes.ok) throw new Error(`Failed to create issue: ${createRes.status}`);
      const created = (await createRes.json()) as { number: number; html_url: string };
      console.log(`✅ Created GitHub Issue #${created.number}: ${created.html_url}`);
    }
  }

  saveJson(STATE_FILE, {
    baseline_sent: true,
    last_notified_at: new Date().toISOString(),
    sent_listing_ids: Array.from(new Set([...state.sent_listing_ids, ...listings.map((l) => l.id)])),
    sent_check_ids: Array.from(new Set([...state.sent_check_ids, ...checkEligibility.map((l) => l.id)])),
    sent_alert_ids: Array.from(new Set([...state.sent_alert_ids, ...alerts.map((a) => a.id)])),
  });
}

if (require.main === module) {
  runGitHubIssueNotification().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
