import * as fs from 'fs';
import * as path from 'path';

function normalizeText(s: string): string {
  return (s || '')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&#x27;|&#39;|&apos;/gi, "'")
    .replace(/&quot;/gi, '"')
    .replace(/&ndash;|&mdash;/gi, '-')
    .replace(/\s+/g, ' ')
    .trim();
}

function isLiteralSubstring(quote: string, sourceText: string): boolean {
  const q = normalizeText(quote).toLowerCase();
  const t = normalizeText(sourceText).toLowerCase();
  if (!q || q.length < 20) return false;
  return t.includes(q);
}

async function fetchPageText(url: string, timeoutMs = 12000): Promise<{ ok: boolean; status: number | string; text: string }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('timeout')), timeoutMs);
  try {
    const res = await fetch(url, {
      headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) InternshipFinder/2.0', 'Accept-Language': 'en-US,en;q=0.9' },
      signal: controller.signal,
      redirect: 'follow',
    });
    if (!res.ok) {
      try { await res.body?.cancel(); } catch {}
      return { ok: false, status: res.status, text: '' };
    }
    const html = await res.text();
    return { ok: true, status: res.status, text: normalizeText(html) };
  } catch (e: any) {
    return { ok: false, status: e?.name === 'AbortError' ? 'timeout' : 'error', text: '' };
  } finally {
    clearTimeout(timer);
  }
}

export async function runQuoteAudit() {
  const listings = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'data/listings.json'), 'utf8'));
  const checkElig = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'data/check_eligibility.json'), 'utf8'));
  const openingSoon = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'config/opening_soon.json'), 'utf8'));

  let totalChecked = 0;
  let totalPassed = 0;
  let totalFailed = 0;
  const failures: Array<{ scope: string; item: string; field: string; quote: string; reason: string }> = [];

  // 1. Audit listings + check_eligibility (quotes must be >= 20 chars & literal substring when non-null)
  for (const [scope, arr] of [['listings.json', listings], ['check_eligibility.json', checkElig]] as const) {
    for (const l of arr) {
      const postingText = `${l.title || ''} ${l.requirements || ''} ${l.description_snippet || ''}`;
      for (const field of ['work_mode_quote', 'nigeria_eligibility_quote'] as const) {
        const q = l.evidence?.[field];
        if (q === null || q === undefined) continue;
        totalChecked++;
        const normQ = normalizeText(String(q));
        if (normQ.length < 20) {
          totalFailed++;
          failures.push({
            scope,
            item: `${l.company} — ${l.title}`,
            field,
            quote: normQ,
            reason: `Quote shorter than 20 chars (${normQ.length} chars) or empty; must be null if no valid quote`,
          });
        } else if (isLiteralSubstring(normQ, postingText)) {
          totalPassed++;
        } else {
          totalFailed++;
          failures.push({
            scope,
            item: `${l.company} — ${l.title}`,
            field,
            quote: normQ,
            reason: 'Not a literal substring of stored posting text',
          });
        }
      }
    }
  }

  // 2. Audit Opening Soon against live official pages + required metadata (page_url, fetched_at, covered_year_or_cycle)
  const pageCache = new Map<string, { ok: boolean; status: number | string; text: string }>();
  for (const entry of openingSoon) {
    // Metadata check
    if (!entry.page_url || !entry.fetched_at || !entry.covered_year_or_cycle) {
      totalChecked++;
      totalFailed++;
      failures.push({
        scope: 'opening_soon.json',
        item: entry.company_or_program,
        field: 'metadata',
        quote: JSON.stringify({ page_url: entry.page_url, fetched_at: entry.fetched_at, covered_year_or_cycle: entry.covered_year_or_cycle }),
        reason: 'Missing required page_url, fetched_at, or covered_year_or_cycle',
      });
    }

    const quoteFields: Array<[string, string | null | undefined]> = [
      ['exact_supporting_sentence', entry.exact_supporting_sentence],
      ['additional_supporting_sentence', entry.additional_supporting_sentence],
      ['stipend_source_line', entry.stipend_source_line],
      ['eligibility_source_line', entry.eligibility_source_line],
    ];
    const nonEmpty = quoteFields.filter(([, v]) => v !== null && v !== undefined && String(v).trim().length > 0);
    if (nonEmpty.length === 0) continue;

    const url = entry.page_url || entry.claim_source || entry.careers_url;
    let page = pageCache.get(url);
    if (!page) {
      page = await fetchPageText(url);
      pageCache.set(url, page);
    }

    // Year consistency check: if covered_year_or_cycle names a 4-digit year, verify the fetched page actually contains that year
    const claimedYears: string[] = String(entry.covered_year_or_cycle || '').match(/\b20\d{2}\b/g) || [];
    if (page.ok && claimedYears.length > 0) {
      const missingYear = claimedYears.find((y) => !page!.text.includes(y) && !(entry.exact_supporting_sentence || '').includes(y));
      if (missingYear) {
        totalChecked++;
        totalFailed++;
        failures.push({
          scope: 'opening_soon.json',
          item: entry.company_or_program,
          field: 'covered_year_or_cycle',
          quote: String(entry.covered_year_or_cycle),
          reason: `Claimed year ${missingYear} does not appear on fetched page ${url}`,
        });
      }
    }

    for (const [field, q] of nonEmpty) {
      totalChecked++;
      const normQ = normalizeText(String(q));
      if (normQ.length < 20) {
        totalFailed++;
        failures.push({
          scope: 'opening_soon.json',
          item: entry.company_or_program,
          field,
          quote: normQ,
          reason: `Quote shorter than 20 chars (${normQ.length} chars)`,
        });
      } else if (!page.ok) {
        totalFailed++;
        failures.push({
          scope: 'opening_soon.json',
          item: entry.company_or_program,
          field,
          quote: normQ,
          reason: `Official page unreachable (${page.status}): ${url}`,
        });
      } else if (isLiteralSubstring(normQ, page.text)) {
        totalPassed++;
      } else {
        totalFailed++;
        failures.push({
          scope: 'opening_soon.json',
          item: entry.company_or_program,
          field,
          quote: normQ,
          reason: `Not a literal substring of fetched page ${url}`,
        });
      }
    }
  }

  console.log('========================================================================================');
  console.log('QUOTE-RULE & YEAR-MATCH AUDIT REPORT (Literal >= 20 chars + Year Consistency)');
  console.log('========================================================================================');
  console.log(`Total Quotes Checked : ${totalChecked}`);
  console.log(`Quotes Passed        : ${totalPassed}`);
  console.log(`Quotes Failed        : ${totalFailed}`);
  if (failures.length > 0) {
    console.log('\nFailing Quotes:');
    failures.forEach((f, idx) => {
      console.log(`  ${idx + 1}. [${f.scope}] ${f.item} (${f.field})`);
      console.log(`     Quote : "${f.quote}"`);
      console.log(`     Reason: ${f.reason}`);
    });
  } else {
    console.log('\n✅ ALL STORED QUOTES PASSED LITERAL SUBSTRING (>=20 CHARS) & YEAR CONSISTENCY CHECKS.');
  }
  console.log('========================================================================================');

  return { totalChecked, totalPassed, totalFailed, failures };
}

if (require.main === module) {
  runQuoteAudit().then((r) => {
    if (r.totalFailed > 0) process.exit(1);
  });
}
