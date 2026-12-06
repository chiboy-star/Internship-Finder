import * as fs from 'fs';
import * as path from 'path';
import * as crypto from 'crypto';

interface Company {
  id: string;
  name: string;
  careers_url: string;
  city: string;
  region: string;
  status?: string;
  watching_status?: 'watching' | 'manual check' | 'unverified' | 'no site found';
  http_status?: number | string;
  last_change_seen?: string;
  alert_count?: number;
  [key: string]: any;
}

interface BaselineLink {
  company: string;
  text: string;
  url: string;
  link_type: 'detail page' | 'form' | 'mailto';
}

interface WatcherSnapshot {
  url: string;
  company: string;
  fetched_at: string;
  content_hash: string;
  detail_links: Array<{ text: string; url: string; link_type: 'detail page' | 'form' | 'mailto' }>;
}

interface WatcherAlert {
  id: string;
  company: string;
  careers_url: string;
  matching_text: string;
  job_url: string;
  detected_at: string;
  status: 'new' | 'reviewed';
}

const DATA_DIR = path.join(process.cwd(), 'data');
const COMPANIES_FILE = path.join(DATA_DIR, 'companies.json');
const SNAPSHOTS_FILE = path.join(DATA_DIR, 'watcher_snapshots.json');
const BASELINE_FILE = path.join(DATA_DIR, 'watcher_baseline.json');
const ALERTS_FILE = path.join(DATA_DIR, 'alerts.json');

const WATCHER_CONTACT = process.env.WATCHER_CONTACT?.trim();
const USER_AGENT = WATCHER_CONTACT
  ? `InternshipFinder/2.0 (Polite Careers Watcher; contact: ${WATCHER_CONTACT})`
  : 'InternshipFinder/2.0 (Polite Careers Watcher)';

const INTERN_KEYWORD_RE = /\b(intern|interns|internship|internships|siwes|industrial\s+attachment|student\s+trainee|trainee|co-op|coop)\b/i;

function hashString(str: string): string {
  return crypto.createHash('sha256').update(str).digest('hex').substring(0, 16);
}

function loadJson<T>(filePath: string, fallback: T): T {
  try {
    if (fs.existsSync(filePath)) return JSON.parse(fs.readFileSync(filePath, 'utf-8'));
  } catch {}
  return fallback;
}

function saveJson(filePath: string, data: any) {
  fs.writeFileSync(filePath, JSON.stringify(data, null, 2), 'utf-8');
}

function decodeEntities(s: string): string {
  return (s || '')
    .replace(/&amp;/gi, '&')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&#x27;|&#39;|&apos;/gi, "'")
    .replace(/&quot;/gi, '"')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Strips scripts, styles, and FAQ / testimonial / blog / blockquote blocks before extracting links.
 */
function stripIgnoredBlocks(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')
    .replace(/<blockquote[\s\S]*?<\/blockquote>/gi, ' ')
    .replace(/<(section|div|article|aside|footer)[^>]*(?:class|id)=["'][^"']*(?:faq|accordion|testimonial|review|quote|blog|news|story|stories|footer)[^"']*["'][^>]*>[\s\S]*?<\/\1>/gi, ' ');
}

function classifyLink(rawHref: string, baseCareersUrl: string): { url: string; link_type: 'detail page' | 'form' | 'mailto' } | null {
  if (!rawHref || rawHref.startsWith('#') || rawHref.startsWith('javascript:')) return null;
  if (rawHref.toLowerCase().startsWith('mailto:')) {
    return { url: rawHref.trim(), link_type: 'mailto' };
  }
  try {
    const u = new URL(rawHref, baseCareersUrl);
    const b = new URL(baseCareersUrl);
    if (!['http:', 'https:'].includes(u.protocol)) return null;
    if (/(facebook|twitter|x\.com|instagram|youtube|tiktok|linkedin\.com\/company)/i.test(u.hostname)) return null;
    if (/\/(blog|news|faq|about|privacy|terms|legal|press|stories|testimonials)\b/i.test(u.pathname)) return null;

    const absUrl = u.toString();
    // Form or application contact link (e.g. Google Forms, Typeform, Airtable, /contact, /apply)
    if (
      /(docs\.google\.com\/forms|forms\.gle|typeform\.com|airtable\.com\/shr|jotform\.com|tally\.so|surveymonkey)/i.test(absUrl) ||
      /\/(contact|apply|application|register|submit|internship-form)\b/i.test(u.pathname)
    ) {
      return { url: absUrl, link_type: 'form' };
    }

    const normU = `${u.origin}${u.pathname.replace(/\/+$/, '')}`.toLowerCase();
    const normB = `${b.origin}${b.pathname.replace(/\/+$/, '')}`.toLowerCase();
    const hasJobQuery = ['gh_jid', 'jobid', 'job_id', 'jid', 'id', 'req_id', 'posting_id'].some((k) => u.searchParams.has(k));
    if (normU === normB && !hasJobQuery) return null;
    if ((u.pathname === '/' || u.pathname === '') && !hasJobQuery) return null;

    const isExternalAts = /(greenhouse\.io|lever\.co|ashbyhq\.com|workable\.com|bamboohr\.com|smartrecruiters\.com|recruitee\.com|teamtailor\.com|myworkdayjobs\.com|breezy\.hr|zohorecruit)/i.test(u.hostname);
    const pathDepth = u.pathname.split('/').filter(Boolean).length;
    if (isExternalAts || hasJobQuery || pathDepth >= 2 || /\/(intern|internship|trainee|siwes|graduate)/i.test(u.pathname)) {
      return { url: absUrl, link_type: 'detail page' };
    }
    return null;
  } catch {
    return null;
  }
}

function extractInternshipDetailLinks(html: string, baseUrl: string): Array<{ text: string; url: string; link_type: 'detail page' | 'form' | 'mailto' }> {
  const cleaned = stripIgnoredBlocks(html);
  const found: Array<{ text: string; url: string; link_type: 'detail page' | 'form' | 'mailto' }> = [];
  const seen = new Set<string>();

  const anchorRe = /<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;
  let m: RegExpExecArray | null;
  while ((m = anchorRe.exec(cleaned)) !== null) {
    const rawHref = (m[1] || '').trim();
    const text = decodeEntities(m[2].replace(/<[^>]+>/g, ' '));
    if (text.length < 4 || text.length > 180) continue;
    if (!INTERN_KEYWORD_RE.test(text) && !INTERN_KEYWORD_RE.test(rawHref)) continue;
    if (/^(do you|how do|what is|can i|faq)\b/i.test(text) || text.endsWith('?')) continue;

    const classified = classifyLink(rawHref, baseUrl);
    if (!classified) continue;
    const key = `${classified.url.toLowerCase()}|${text.toLowerCase()}`;
    if (!seen.has(key)) {
      seen.add(key);
      found.push({ text, url: classified.url, link_type: classified.link_type });
    }
  }

  return found;
}

async function fetchWithHardTimeout(url: string, timeoutMs = 8000): Promise<{ ok: boolean; status: number | string; html: string }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('timeout')), timeoutMs);
  try {
    const res = await fetch(url, {
      headers: { 'User-Agent': USER_AGENT, Accept: 'text/html,application/xhtml+xml,*/*;q=0.8' },
      signal: controller.signal,
      redirect: 'follow',
    });
    if (!res.ok) {
      try { await res.body?.cancel(); } catch {}
      return { ok: false, status: res.status, html: '' };
    }
    const html = await res.text();
    return { ok: true, status: res.status, html };
  } catch (e: any) {
    return { ok: false, status: e?.name === 'AbortError' ? 'timeout' : 'network_error', html: '' };
  } finally {
    clearTimeout(timer);
  }
}

export async function runCareersWatcher() {
  console.log('========================================================================================');
  console.log('STEP E: CAREERS-PAGE WATCHER (Diff-Only Alerts, No FAQ/Testimonials, Detail Links Only)');
  console.log('========================================================================================');

  const companies = loadJson<Company[]>(COMPANIES_FILE, []);
  const prevSnapshots = loadJson<Record<string, WatcherSnapshot>>(SNAPSHOTS_FILE, {});
  const forceBaseline = process.env.WATCHER_RESET_BASELINE === 'true';
  const isFirstBaselineRun =
    forceBaseline ||
    Object.keys(prevSnapshots).length === 0 ||
    Object.values(prevSnapshots).every((s: any) => !Array.isArray(s.detail_links));

  // If upgrading or resetting baseline, start fresh
  const snapshots: Record<string, WatcherSnapshot> = isFirstBaselineRun ? {} : { ...prevSnapshots };
  const existingAlerts = isFirstBaselineRun ? [] : loadJson<WatcherAlert[]>(ALERTS_FILE, []);
  const newAlertsThisRun: WatcherAlert[] = [];
  const baselineVisibleLinks: BaselineLink[] = [];

  let watchedCount = 0;
  let manualCheckCount = 0;
  let unreachableCount = 0;
  let baselineCapturedCount = 0;

  let idx = 0;
  const CONCURRENCY = 10;

  async function worker() {
    while (idx < companies.length) {
      const i = idx++;
      const comp = companies[i];
      const url = comp.careers_url;
      if (!url || !url.startsWith('http')) {
        comp.watching_status = 'no site found';
        unreachableCount++;
        continue;
      }

      const res = await fetchWithHardTimeout(url, 8000);
      comp.http_status = res.status;

      if (res.status === 403) {
        comp.watching_status = 'manual check';
        comp.last_change_seen = 'Access restricted (403 Forbidden)';
        manualCheckCount++;
        continue;
      }

      if (!res.ok) {
        comp.watching_status = comp.watching_status === 'no site found' ? 'no site found' : 'unverified';
        comp.last_change_seen = `Unreachable (${res.status})`;
        unreachableCount++;
        continue;
      }

      watchedCount++;
      comp.watching_status = 'watching';
      comp.status = 'verified';

      const detailLinks = extractInternshipDetailLinks(res.html, url);
      const contentHash = hashString(detailLinks.map((l) => `${l.text}|${l.url}`).sort().join('\n') || res.html.slice(0, 2000));
      const prev = snapshots[url];

      if (!prev) {
        // Baseline capture — list in baseline summary, do NOT alert on them again later
        baselineCapturedCount++;
        for (const l of detailLinks) {
          baselineVisibleLinks.push({ company: comp.name, text: l.text, url: l.url, link_type: l.link_type });
        }
        comp.last_change_seen = `Baseline captured (${new Date().toISOString().slice(0, 10)})`;
        comp.alert_count = 0;
      } else {
        const prevUrls = new Set((prev.detail_links || []).map((l) => l.url.toLowerCase()));
        const addedLinks = detailLinks.filter((l) => !prevUrls.has(l.url.toLowerCase()));
        if (addedLinks.length > 0) {
          comp.last_change_seen = `New internship link(s) detected (${new Date().toISOString().slice(0, 10)})`;
          for (const link of addedLinks) {
            const alertId = `alert_${hashString(`${comp.name}|${link.url}`)}`;
            if (!existingAlerts.some((a) => a.id === alertId)) {
              const alert: WatcherAlert = {
                id: alertId,
                company: comp.name,
                careers_url: url,
                matching_text: link.text,
                job_url: link.url,
                detected_at: new Date().toISOString(),
                status: 'new',
              };
              newAlertsThisRun.push(alert);
              existingAlerts.push(alert);
            }
          }
          comp.alert_count = existingAlerts.filter((a) => a.company === comp.name).length;
        } else if (prev.content_hash !== contentHash) {
          comp.last_change_seen = `Page changed, no new intern links (${new Date().toISOString().slice(0, 10)})`;
        }
      }

      snapshots[url] = {
        url,
        company: comp.name,
        fetched_at: new Date().toISOString(),
        content_hash: contentHash,
        detail_links: detailLinks,
      };
    }
  }

  console.log(`Watching ${companies.length} companies (concurrency=${CONCURRENCY}, 8s hard timeout)...`);
  await Promise.all(Array.from({ length: CONCURRENCY }, () => worker()));

  saveJson(SNAPSHOTS_FILE, snapshots);
  saveJson(ALERTS_FILE, existingAlerts);
  saveJson(COMPANIES_FILE, companies);
  if (isFirstBaselineRun || baselineVisibleLinks.length > 0) {
    saveJson(BASELINE_FILE, { captured_at: new Date().toISOString(), links: baselineVisibleLinks });
  }

  console.log('\n========================================================================================');
  console.log('WATCHER SUMMARY:');
  console.log(`- Mode                         : ${isFirstBaselineRun ? 'BASELINE CAPTURE (first run)' : 'DIFF CHECK'}`);
  console.log(`- Actively Watched (HTTP 200)  : ${watchedCount}`);
  console.log(`- Manual Check (HTTP 403)      : ${manualCheckCount}`);
  console.log(`- Unreachable / No Site Found  : ${unreachableCount}`);
  console.log(`- New Baselines Captured       : ${baselineCapturedCount}`);
  console.log(`- Baseline Visible Intern Links: ${baselineVisibleLinks.length}`);
  console.log(`- New Diff Alerts This Run     : ${newAlertsThisRun.length}`);
  console.log(`- Total Active Alerts Stored   : ${existingAlerts.length}`);
  if (baselineVisibleLinks.length > 0) {
    console.log('\nBaseline Visible Internship/Trainee/SIWES Links (shown once in baseline summary; will not re-alert):');
    baselineVisibleLinks.forEach((b, i) => {
      console.log(`  ${i + 1}. [${b.company}] "${b.text}" -> ${b.url} (${b.link_type})`);
    });
  }
  if (existingAlerts.length > 0) {
    console.log('\nActive Diff Alerts:');
    existingAlerts.forEach((a, i) => {
      console.log(`  ${i + 1}. [${a.company}] "${a.matching_text}" -> ${a.job_url}`);
    });
  }
  console.log('========================================================================================');
}

if (require.main === module) {
  runCareersWatcher().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
