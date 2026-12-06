import * as fs from 'fs';
import * as path from 'path';

interface DiscoveredBoard {
  company: string;
  careers_url: string;
  system: string;
  slug: string;
  endpoint: string;
  status: string;
  jobs: number;
  origin: 'failed-board' | 'lagos';
}

const FAILED_BOARDS: Array<{ name: string; careers_url: string; candidateProbes: Array<{ system: string; slug: string }> }> = [
  { name: 'Paystack', careers_url: 'https://paystack.com/careers', candidateProbes: [{ system: 'greenhouse', slug: 'paystack' }, { system: 'lever', slug: 'paystack' }, { system: 'ashby', slug: 'paystack' }, { system: 'workable', slug: 'paystack' }, { system: 'bamboohr', slug: 'paystack' }] },
  { name: 'Andela', careers_url: 'https://www.andela.com/careers', candidateProbes: [{ system: 'greenhouse', slug: 'andela' }, { system: 'greenhouse', slug: 'andelacareers' }, { system: 'lever', slug: 'andela' }, { system: 'ashby', slug: 'andela' }, { system: 'workable', slug: 'andela' }] },
  { name: 'Automattic', careers_url: 'https://automattic.com/work-with-us/', candidateProbes: [{ system: 'greenhouse', slug: 'automattic' }, { system: 'ashby', slug: 'automattic' }, { system: 'lever', slug: 'automattic' }] },
  { name: 'Zapier', careers_url: 'https://zapier.com/jobs', candidateProbes: [{ system: 'greenhouse', slug: 'zapier' }, { system: 'ashby', slug: 'zapier' }, { system: 'lever', slug: 'zapier' }] },
  { name: 'Docker', careers_url: 'https://www.docker.com/careers/', candidateProbes: [{ system: 'greenhouse', slug: 'docker' }, { system: 'ashby', slug: 'docker' }, { system: 'lever', slug: 'docker' }, { system: 'greenhouse', slug: 'dockerinc' }] },
  { name: 'Scale AI', careers_url: 'https://scale.com/careers', candidateProbes: [{ system: 'greenhouse', slug: 'scaleai' }, { system: 'ashby', slug: 'scaleai' }, { system: 'lever', slug: 'scaleai' }] },
  { name: 'Gusto', careers_url: 'https://gusto.com/about/careers', candidateProbes: [{ system: 'greenhouse', slug: 'gusto' }, { system: 'ashby', slug: 'gusto' }] },
  { name: 'Atlassian', careers_url: 'https://www.atlassian.com/company/careers', candidateProbes: [{ system: 'greenhouse', slug: 'atlassian' }, { system: 'ashby', slug: 'atlassian' }, { system: 'smartrecruiters', slug: 'Atlassian' }] },
  { name: 'Deliveroo', careers_url: 'https://careers.deliveroo.co.uk/', candidateProbes: [{ system: 'greenhouse', slug: 'deliveroo' }, { system: 'ashby', slug: 'deliveroo' }, { system: 'greenhouse', slug: 'deliveroocareers' }] },
  { name: 'Cursor', careers_url: 'https://www.cursor.com/careers', candidateProbes: [{ system: 'ashby', slug: 'cursor' }, { system: 'ashby', slug: 'anysphere' }, { system: 'greenhouse', slug: 'cursor' }, { system: 'greenhouse', slug: 'anysphere' }] },
];

function extractAtsCandidatesFromHtml(html: string, pageUrl: string): Array<{ system: string; slug: string }> {
  const found: Array<{ system: string; slug: string }> = [];
  const seen = new Set<string>();
  const add = (system: string, slug: string) => {
    const clean = slug.replace(/[^a-zA-Z0-9._-]/g, '').trim();
    if (!clean || clean.length < 2 || ['embed', 'jobs', 'careers', 'api', 'v1', 'v0', 'widget', 'js', 'css', 'assets', 'www'].includes(clean.toLowerCase())) return;
    const key = `${system}:${clean.toLowerCase()}`;
    if (!seen.has(key)) {
      seen.add(key);
      found.push({ system, slug: clean });
    }
  };

  const combined = `${pageUrl}\n${html}`;
  const patterns: Array<[string, RegExp]> = [
    ['greenhouse', /(?:boards|job-boards)(?:\.eu)?\.greenhouse\.io\/([a-zA-Z0-9_-]+)/gi],
    ['greenhouse', /boards-api\.greenhouse\.io\/v1\/boards\/([a-zA-Z0-9_-]+)/gi],
    ['greenhouse', /greenhouse\.io\/embed\/job_board[^"'\s]*[?&]for=([a-zA-Z0-9_-]+)/gi],
    ['lever', /jobs\.(?:eu\.)?lever\.co\/([a-zA-Z0-9_-]+)/gi],
    ['lever', /api\.lever\.co\/v0\/postings\/([a-zA-Z0-9_-]+)/gi],
    ['ashby', /jobs\.ashbyhq\.com\/([a-zA-Z0-9._-]+)/gi],
    ['ashby', /api\.ashbyhq\.com\/posting-api\/job-board\/([a-zA-Z0-9._-]+)/gi],
    ['workable', /apply\.workable\.com\/([a-zA-Z0-9_-]+)/gi],
    ['smartrecruiters', /(?:careers|jobs)\.smartrecruiters\.com\/([a-zA-Z0-9_-]+)/gi],
    ['recruitee', /https?:\/\/([a-zA-Z0-9-]+)\.recruitee\.com/gi],
    ['bamboohr', /https?:\/\/([a-zA-Z0-9-]+)\.bamboohr\.com/gi],
    ['teamtailor', /https?:\/\/([a-zA-Z0-9-]+)\.teamtailor\.com/gi],
  ];

  for (const [sys, re] of patterns) {
    let m: RegExpExecArray | null;
    while ((m = re.exec(combined)) !== null) {
      add(sys, m[1]);
    }
  }
  return found;
}

async function testEndpoint(system: string, slug: string): Promise<{ ok: boolean; status: string; jobs: number; endpoint: string }> {
  let endpoint = '';
  if (system === 'greenhouse') endpoint = `https://boards-api.greenhouse.io/v1/boards/${slug}/jobs`;
  else if (system === 'lever') endpoint = `https://api.lever.co/v0/postings/${slug}?mode=json`;
  else if (system === 'ashby') endpoint = `https://api.ashbyhq.com/posting-api/job-board/${slug}`;
  else if (system === 'workable') endpoint = `https://apply.workable.com/api/v1/widget/accounts/${slug}`;
  else if (system === 'smartrecruiters') endpoint = `https://api.smartrecruiters.com/v1/companies/${slug}/postings`;
  else if (system === 'recruitee') endpoint = `https://${slug}.recruitee.com/api/offers/`;
  else if (system === 'bamboohr') endpoint = `https://${slug}.bamboohr.com/careers/list`;
  else if (system === 'teamtailor') endpoint = `https://${slug}.teamtailor.com/jobs.rss`;
  else return { ok: false, status: 'unsupported', jobs: 0, endpoint: '' };

  try {
    const res = await fetch(endpoint, {
      headers: { 'User-Agent': 'InternshipFinder/2.0', Accept: 'application/json, application/xml, text/xml, */*' },
      signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) return { ok: false, status: `HTTP ${res.status}`, jobs: 0, endpoint };
    if (system === 'teamtailor') {
      const xml = await res.text();
      const count = (xml.match(/<item>/gi) || []).length;
      return { ok: true, status: 'ok', jobs: count, endpoint };
    }
    const data = await res.json();
    let count = 0;
    if (system === 'greenhouse') count = Array.isArray(data?.jobs) ? data.jobs.length : 0;
    else if (system === 'lever') count = Array.isArray(data) ? data.length : 0;
    else if (system === 'ashby') count = Array.isArray(data?.jobs) ? data.jobs.length : 0;
    else if (system === 'workable') count = Array.isArray(data?.jobs) ? data.jobs.length : 0;
    else if (system === 'smartrecruiters') count = typeof data?.totalFound === 'number' ? data.totalFound : (Array.isArray(data?.content) ? data.content.length : 0);
    else if (system === 'recruitee') count = Array.isArray(data?.offers) ? data.offers.length : 0;
    else if (system === 'bamboohr') count = Array.isArray(data?.result) ? data.result.length : 0;
    return { ok: true, status: 'ok', jobs: count, endpoint };
  } catch (e: any) {
    return { ok: false, status: e?.name === 'TimeoutError' ? 'timed out' : 'error', jobs: 0, endpoint };
  }
}

async function fetchHtml(url: string): Promise<{ ok: boolean; status: number | string; html: string; finalUrl: string }> {
  try {
    const res = await fetch(url, {
      headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) InternshipFinder/2.0' },
      signal: AbortSignal.timeout(8000),
      redirect: 'follow',
    });
    if (!res.ok) return { ok: false, status: res.status, html: '', finalUrl: res.url || url };
    const html = await res.text();
    return { ok: true, status: res.status, html, finalUrl: res.url || url };
  } catch (e: any) {
    return { ok: false, status: e?.name === 'TimeoutError' ? 'timeout' : 'error', html: '', finalUrl: url };
  }
}

async function main() {
  const lagosConfig: Array<{ company: string; careers_url: string }> = JSON.parse(
    fs.readFileSync(path.join(process.cwd(), 'config', 'lagos.json'), 'utf8')
  );

  const results: DiscoveredBoard[] = [];

  console.log('=== PART 1: AUDITING 10 FAILED BOARDS ===');
  for (const fb of FAILED_BOARDS) {
    const page = await fetchHtml(fb.careers_url);
    const htmlCandidates = page.ok ? extractAtsCandidatesFromHtml(page.html, page.finalUrl) : [];
    const allCandidates = [...htmlCandidates, ...fb.candidateProbes];
    const seen = new Set<string>();
    let matched: DiscoveredBoard | null = null;

    for (const c of allCandidates) {
      const k = `${c.system}:${c.slug.toLowerCase()}`;
      if (seen.has(k)) continue;
      seen.add(k);
      const t = await testEndpoint(c.system, c.slug);
      if (t.ok) {
        matched = {
          company: fb.name,
          careers_url: fb.careers_url,
          system: c.system,
          slug: c.slug,
          endpoint: t.endpoint,
          status: 'ok',
          jobs: t.jobs,
          origin: 'failed-board',
        };
        break;
      }
    }

    if (matched) {
      results.push(matched);
      console.log(`  [FOUND] ${matched.company} -> ${matched.system}/${matched.slug} (${matched.jobs} jobs)`);
    } else {
      results.push({
        company: fb.name,
        careers_url: fb.careers_url,
        system: htmlCandidates[0]?.system || 'custom/none',
        slug: htmlCandidates[0]?.slug || '-',
        endpoint: '-',
        status: page.ok ? 'no public ATS found' : `careers page ${page.status}`,
        jobs: 0,
        origin: 'failed-board',
      });
      console.log(`  [NONE]  ${fb.name} (careers page: ${page.status}, html ATS hits: ${htmlCandidates.map(x => `${x.system}/${x.slug}`).join(', ') || 'none'})`);
    }
  }

  console.log(`\n=== PART 2: SCANNING ${lagosConfig.length} LAGOS COMPANIES FOR PUBLIC ATS BOARDS ===`);
  let idx = 0;
  const CONCURRENCY = 12;
  async function worker() {
    while (idx < lagosConfig.length) {
      const i = idx++;
      const item = lagosConfig[i];
      if (!item.careers_url) continue;
      // Skip Moniepoint/Paystack if already handled
      const page = await fetchHtml(item.careers_url);
      if (!page.ok) continue;
      const candidates = extractAtsCandidatesFromHtml(page.html, page.finalUrl);
      for (const c of candidates) {
        const t = await testEndpoint(c.system, c.slug);
        if (t.ok) {
          results.push({
            company: item.company,
            careers_url: item.careers_url,
            system: c.system,
            slug: c.slug,
            endpoint: t.endpoint,
            status: 'ok',
            jobs: t.jobs,
            origin: 'lagos',
          });
          console.log(`  [LAGOS FOUND] ${item.company} -> ${c.system}/${c.slug} (${t.jobs} jobs)`);
          break;
        }
      }
    }
  }
  await Promise.all(Array.from({ length: CONCURRENCY }, () => worker()));

  fs.writeFileSync(path.join(process.cwd(), 'data', 'discovered_boards.json'), JSON.stringify(results, null, 2));
  console.log(`\nSaved ${results.length} rows to data/discovered_boards.json`);
}

main().catch(console.error);
