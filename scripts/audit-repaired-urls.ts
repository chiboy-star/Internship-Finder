import * as fs from 'fs';
import * as path from 'path';

async function fetchMeta(url: string, timeoutMs = 6000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('timeout')), timeoutMs);
  try {
    const res = await fetch(url, {
      headers: { 'User-Agent': 'InternshipFinder/2.0 (Polite Careers Watcher)' },
      signal: controller.signal,
      redirect: 'follow',
    });
    if (!res.ok) {
      try { await res.body?.cancel(); } catch {}
      return { ok: false, status: res.status, title: '', hasKw: false, finalUrl: res.url || url };
    }
    const html = await res.text();
    const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
    const title = titleMatch ? titleMatch[1].replace(/\s+/g, ' ').replace(/&amp;/gi, '&').replace(/&#x27;|&#39;/gi, "'").trim().slice(0, 80) : '(no title)';
    const text = html.replace(/<script[\s\S]*?<\/script>/gi, ' ').replace(/<style[\s\S]*?<\/style>/gi, ' ').replace(/<[^>]+>/g, ' ').toLowerCase();
    const hasKw = /\b(career|careers|jobs|join\s+us|join\s+our\s+team|work\s+with\s+us)\b/i.test(text);
    return { ok: true, status: res.status, title, hasKw, finalUrl: res.url || url };
  } catch (e: any) {
    return { ok: false, status: e?.name === 'AbortError' ? 'timeout' : 'error', title: '', hasKw: false, finalUrl: url };
  } finally {
    clearTimeout(timer);
  }
}

async function main() {
  const lagos = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'config/lagos.json'), 'utf8'));
  const companies = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'data/companies.json'), 'utf8'));

  // Remove stale rejected UNICEF and Pinterest, and clean Ritual URL
  const cleanedCompanies = companies.filter((c: any) => !/^UNICEF\b/i.test(c.name) && c.name !== 'Pinterest');
  for (const c of cleanedCompanies) {
    if (c.name === 'Ritual' && c.careers_url.includes('utm_')) {
      c.careers_url = 'https://weworkremotely.com/remote-jobs/ritual-software-engineer-intern';
      c.evidence_url = c.careers_url;
    }
    // Strip Google Analytics _gl tracking params if any
    if (c.careers_url && c.careers_url.includes('_gl=')) {
      try {
        const u = new URL(c.careers_url);
        u.searchParams.delete('_gl');
        c.careers_url = u.toString();
      } catch {}
    }
  }
  fs.writeFileSync(path.join(process.cwd(), 'data/companies.json'), JSON.stringify(cleanedCompanies, null, 2));

  const lagosMap = new Map<string, string>(lagos.map((c: any) => [c.company.toLowerCase(), c.careers_url]));
  const repaired = cleanedCompanies.filter(
    (c: any) => lagosMap.has(c.name.toLowerCase()) && c.careers_url !== lagosMap.get(c.name.toLowerCase())
  );

  const rows: any[] = new Array(repaired.length);
  let idx = 0;
  async function worker() {
    while (idx < repaired.length) {
      const i = idx++;
      const c = repaired[i];
      const oldUrl = lagosMap.get(c.name.toLowerCase()) || '';
      const info = await fetchMeta(c.careers_url, 6000);
      const flags: string[] = [];
      if (!info.ok) flags.push(`HTTP ${info.status}`);
      if (/\/(blog|news|press|article)\b/i.test(info.finalUrl) || /\b(blog|news)\b/i.test(info.title)) flags.push('BLOG/NEWS');
      if (/\b(for sale|parked|domain|godaddy|sedo|hugedomains|404|not found|coming soon|index of)\b/i.test(info.title)) flags.push('PARKED/WRONG');
      // Check if host changed completely to an unrelated domain (excluding known ATS domains and known rebrands like mypaga->wearepaga, geegpay->raenest)
      try {
        const oldHost = new URL(oldUrl).hostname.replace(/^www\./, '').split('.')[0];
        const newHost = new URL(info.finalUrl).hostname.replace(/^www\./, '');
        const isAts = /(bamboohr|greenhouse|lever|ashbyhq|workable|teamtailor|smartrecruiters|recruitee|zohorecruit)/i.test(newHost);
        if (!isAts && !newHost.includes(oldHost.slice(0, 4))) {
          flags.push(`HOST_CHANGED(${newHost})`);
        }
      } catch {}
      rows[i] = {
        name: c.name,
        oldUrl,
        newUrl: c.careers_url,
        title: info.title,
        hasKw: info.hasKw,
        flag: flags.join('; ') || 'ok',
      };
    }
  }
  await Promise.all(Array.from({ length: 12 }, () => worker()));

  fs.writeFileSync(path.join(process.cwd(), 'data/repaired_urls_audit.json'), JSON.stringify(rows, null, 2));
  console.log(`Audited ${rows.length} repaired URLs:`);
  rows.forEach((r, i) => {
    console.log(`${i + 1}. ${r.name} | ${r.oldUrl} -> ${r.newUrl} | Title: "${r.title}" | career/jobs/join: ${r.hasKw ? 'yes' : 'no'} | Flag: ${r.flag}`);
  });
}

main().catch(console.error);
