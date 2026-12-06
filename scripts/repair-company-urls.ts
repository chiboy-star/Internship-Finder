import * as fs from 'fs';
import * as path from 'path';

const DATA_DIR = path.join(process.cwd(), 'data');
const COMPANIES_FILE = path.join(DATA_DIR, 'companies.json');

const WATCHER_CONTACT = process.env.WATCHER_CONTACT?.trim();
const USER_AGENT = WATCHER_CONTACT
  ? `InternshipFinder/2.0 (Polite Careers Watcher; contact: ${WATCHER_CONTACT})`
  : 'InternshipFinder/2.0 (Polite Careers Watcher)';

async function probeUrl(url: string, timeoutMs = 6000): Promise<{ ok: boolean; status: number | string; html: string; finalUrl: string }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('timeout')), timeoutMs);
  try {
    const res = await fetch(url, {
      headers: { 'User-Agent': USER_AGENT, Accept: 'text/html,application/xhtml+xml,*/*;q=0.8' },
      signal: controller.signal,
      redirect: 'follow',
    });
    const finalUrl = res.url || url;
    if (!res.ok) {
      try { await res.body?.cancel(); } catch {}
      return { ok: false, status: res.status, html: '', finalUrl };
    }
    const html = await res.text();
    return { ok: true, status: res.status, html, finalUrl };
  } catch (e: any) {
    return { ok: false, status: e?.name === 'AbortError' ? 'timeout' : 'error', html: '', finalUrl: url };
  } finally {
    clearTimeout(timer);
  }
}

const KNOWN_ATS_HOSTS = /(bamboohr\.com|workable\.com|lever\.co|greenhouse\.io|ashbyhq\.com|notion\.so|notion\.site|app\.notion\.com|teamtailor\.com|smartrecruiters\.com|recruitee\.com|myworkdayjobs\.com)/i;
const UNSAFE_OR_UNRELATED_CONTENT = /\b(casino|pokies|gambling|betting|slots|jackpot|adult\s+content|porn|escort|domain\s+for\s+sale|buy\s+this\s+domain|parked\s+domain)\b/i;

function isSafeHostAndContent(origUrl: string, finalUrl: string, html: string): boolean {
  if (UNSAFE_OR_UNRELATED_CONTENT.test(html)) return false;
  try {
    const origHost = new URL(origUrl).hostname.replace(/^www\./, '');
    const newHost = new URL(finalUrl).hostname.replace(/^www\./, '');
    if (KNOWN_ATS_HOSTS.test(newHost)) return true;
    const origBrand = origHost.split('.')[0];
    return newHost.includes(origBrand.slice(0, Math.min(4, origBrand.length)));
  } catch {
    return false;
  }
}

function findCareersLinkOnHomepage(html: string, baseUrl: string): string | null {
  const anchorRe = /<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;
  let m: RegExpExecArray | null;
  while ((m = anchorRe.exec(html)) !== null) {
    const href = (m[1] || '').trim();
    const text = (m[2] || '').replace(/<[^>]+>/g, ' ').trim().toLowerCase();
    if (!href || href.startsWith('#') || href.startsWith('mailto:') || href.startsWith('javascript:')) continue;
    if (/\b(careers?|jobs?|join\s+us|work\s+with\s+us|open\s+roles|vacancies)\b/i.test(text) || /\/(careers?|jobs?|join-us|work-with-us|vacancies)\b/i.test(href)) {
      try {
        return new URL(href, baseUrl).toString();
      } catch {}
    }
  }
  return null;
}

export async function repairUnreachableCompanyUrls() {
  const companies = JSON.parse(fs.readFileSync(COMPANIES_FILE, 'utf-8'));
  const targets = companies.filter((c: any) => c.watching_status !== 'watching' && c.watching_status !== 'manual check');
  console.log(`Auditing ${targets.length} unreachable company URLs (concurrency=12, 6s hard timeout)...`);

  let repairedCount = 0;
  let manual403Count = 0;
  let noSiteFoundCount = 0;
  const repairedSamples: Array<{ name: string; oldUrl: string; newUrl: string }> = [];

  let idx = 0;
  const CONCURRENCY = 12;

  async function worker() {
    while (idx < targets.length) {
      const i = idx++;
      const comp = targets[i];
      const oldUrl = comp.careers_url || '';
      let origin = '';
      try {
        origin = new URL(oldUrl).origin;
      } catch {
        comp.watching_status = 'no site found';
        comp.status = 'unverified';
        comp.last_change_seen = 'No site found (invalid URL)';
        noSiteFoundCount++;
        continue;
      }

      // 1. Check root homepage first
      const rootRes = await probeUrl(origin, 6000);
      if (rootRes.status === 403) {
        comp.watching_status = 'manual check';
        comp.http_status = 403;
        comp.last_change_seen = 'Access restricted (403 Forbidden)';
        manual403Count++;
        continue;
      }

      if (rootRes.ok && isSafeHostAndContent(oldUrl, rootRes.finalUrl, rootRes.html)) {
        // Look for an explicit careers/jobs link on the homepage
        const discoveredLink = findCareersLinkOnHomepage(rootRes.html, rootRes.finalUrl);
        if (discoveredLink) {
          const linkRes = await probeUrl(discoveredLink, 6000);
          if (linkRes.ok && isSafeHostAndContent(oldUrl, linkRes.finalUrl, linkRes.html)) {
            comp.careers_url = linkRes.finalUrl;
            comp.evidence_url = linkRes.finalUrl;
            comp.http_status = 200;
            comp.watching_status = 'watching';
            comp.status = 'verified';
            comp.last_change_seen = `Repaired careers URL (${new Date().toISOString().slice(0, 10)})`;
            repairedCount++;
            repairedSamples.push({ name: comp.name, oldUrl, newUrl: linkRes.finalUrl });
            continue;
          } else if (linkRes.status === 403) {
            comp.careers_url = discoveredLink;
            comp.watching_status = 'manual check';
            comp.http_status = 403;
            comp.last_change_seen = 'Access restricted (403 Forbidden)';
            manual403Count++;
            continue;
          }
        }

        // Try /jobs or /career or fallback to reachable homepage
        let foundAlt = false;
        for (const p of ['/jobs', '/career', '/join-us', '/about']) {
          const altRes = await probeUrl(`${origin}${p}`, 5000);
          if (altRes.ok) {
            comp.careers_url = altRes.finalUrl;
            comp.evidence_url = altRes.finalUrl;
            comp.http_status = 200;
            comp.watching_status = 'watching';
            comp.status = 'verified';
            comp.last_change_seen = `Repaired careers URL (${new Date().toISOString().slice(0, 10)})`;
            repairedCount++;
            repairedSamples.push({ name: comp.name, oldUrl, newUrl: altRes.finalUrl });
            foundAlt = true;
            break;
          }
        }
        if (foundAlt) continue;

        // Homepage itself is reachable
        comp.careers_url = rootRes.finalUrl;
        comp.evidence_url = rootRes.finalUrl;
        comp.http_status = 200;
        comp.watching_status = 'watching';
        comp.status = 'verified';
        comp.last_change_seen = `Repaired to reachable root site (${new Date().toISOString().slice(0, 10)})`;
        repairedCount++;
        repairedSamples.push({ name: comp.name, oldUrl, newUrl: rootRes.finalUrl });
        continue;
      }

      // Truly unreachable
      comp.watching_status = 'no site found';
      comp.status = 'unverified';
      comp.last_change_seen = `No site found (${rootRes.status})`;
      noSiteFoundCount++;
    }
  }

  await Promise.all(Array.from({ length: CONCURRENCY }, () => worker()));
  fs.writeFileSync(COMPANIES_FILE, JSON.stringify(companies, null, 2));

  console.log('\n========================================================================================');
  console.log('STEP F: UNREACHABLE COMPANY URL REPAIR RESULTS');
  console.log('========================================================================================');
  console.log(`- Unreachable Companies Audited : ${targets.length}`);
  console.log(`- Repaired to Reachable URL     : ${repairedCount}`);
  console.log(`- Reclassified as Manual (403)  : ${manual403Count}`);
  console.log(`- Marked "no site found"        : ${noSiteFoundCount}`);
  if (repairedSamples.length > 0) {
    console.log('\nSample Repaired URLs (first 10):');
    repairedSamples.slice(0, 10).forEach((s, idx) => {
      console.log(`  ${idx + 1}. ${s.name}: ${s.oldUrl} -> ${s.newUrl}`);
    });
  }
  console.log('========================================================================================');
}

if (require.main === module) {
  repairUnreachableCompanyUrls().catch(console.error);
}
