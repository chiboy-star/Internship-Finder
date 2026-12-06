import fs from 'fs';
import path from 'path';

interface RejectedItem {
  title: string;
  company: string;
  url: string;
  source: string;
  location: string;
  reason_code: string;
  reason: string;
  stage?: 'duplicate' | 'stage_a' | 'stage_c';
  snippet?: string;
  rejected_at: string;
  quote?: string;
}

interface ListingItem {
  id: string;
  source: string;
  company: string;
  title: string;
  location: string;
  apply_url: string;
  evidence?: {
    work_mode_quote?: string;
    nigeria_eligibility_quote?: string;
  };
}

interface SourceFunnelRow {
  source: string;
  fetched: number;
  duplicate: number;
  stage_a_reject: number;
  stage_a_passed: number;
  stage_c_reject: number;
  check_eligibility: number;
  verified: number;
}

const STAGE_C_REASON_CODES = new Set([
  'REGION_LOCKED',
  'NOT_INTERNSHIP',
  'NOT_SOFTWARE_ENGINEERING',
  'NOT_OPEN_TO_NIGERIA',
  'LOW_CONFIDENCE',
  'STAGE_C_GATE_FAILED',
]);

function inferStage(item: RejectedItem): 'duplicate' | 'stage_a' | 'stage_c' {
  if (item.stage === 'duplicate' || item.stage === 'stage_a' || item.stage === 'stage_c') {
    return item.stage;
  }
  if (item.reason_code === 'DUPLICATE_LISTING') return 'duplicate';
  if (STAGE_C_REASON_CODES.has(item.reason_code)) return 'stage_c';
  return 'stage_a';
}

function runReport() {
  const meta = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'data/meta.json'), 'utf8'));
  const rejected: RejectedItem[] = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'data/rejected.json'), 'utf8'));
  const listings: ListingItem[] = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'data/listings.json'), 'utf8'));
  const checkEligibility: ListingItem[] = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'data/check_eligibility.json'), 'utf8'));

  const bySource: Record<string, SourceFunnelRow> = {};
  const ensure = (src: string) => {
    if (!bySource[src]) {
      bySource[src] = {
        source: src,
        fetched: 0,
        duplicate: 0,
        stage_a_reject: 0,
        stage_a_passed: 0,
        stage_c_reject: 0,
        check_eligibility: 0,
        verified: 0,
      };
    }
    return bySource[src];
  };

  // Seed from meta.funnel keys (actual listing sources)
  const funnelSources = Object.keys(meta.funnel || {});
  for (const src of funnelSources) {
    const row = ensure(src);
    row.fetched = meta.funnel[src]?.fetched ?? meta.sources[src]?.count ?? 0;
  }

  for (const item of rejected) {
    const row = ensure(item.source || 'unknown');
    const st = inferStage(item);
    if (st === 'duplicate') row.duplicate++;
    else if (st === 'stage_a') row.stage_a_reject++;
    else row.stage_c_reject++;
  }

  for (const item of listings) {
    ensure(item.source || 'unknown').verified++;
  }

  for (const item of checkEligibility) {
    ensure(item.source || 'unknown').check_eligibility++;
  }

  for (const row of Object.values(bySource)) {
    row.stage_a_passed = row.stage_c_reject + row.check_eligibility + row.verified;
    if (row.fetched === 0 && meta.sources[row.source]?.count) {
      row.fetched = meta.sources[row.source].count;
    }
  }

  console.log('============================================================================================================');
  console.log('RECONCILED FUNNEL REPORT PER SOURCE');
  console.log('  Identity 1 (Raw):     Raw = Dup + StgA_Rej + StgA_Pass');
  console.log('  Identity 2 (Stage C): StgA_Pass = StgC_Rej + Check + Verif');
  console.log('============================================================================================================');
  console.log(
    'Source'.padEnd(20) +
    'Raw'.padStart(8) +
    'Dup'.padStart(8) +
    'StgA Rej'.padStart(10) +
    'StgA Pass'.padStart(11) +
    'StgC Rej'.padStart(10) +
    'Check'.padStart(8) +
    'Verif'.padStart(8) +
    'Identity Check'.padStart(22)
  );
  console.log('-'.repeat(105));

  let totRaw = 0, totDup = 0, totA = 0, totAPass = 0, totC = 0, totChk = 0, totVer = 0;
  const errors: string[] = [];

  for (const row of Object.values(bySource)) {
    const rawBalanced = row.fetched === row.duplicate + row.stage_a_reject + row.stage_a_passed;
    const stageCBalanced = row.stage_a_passed === row.stage_c_reject + row.check_eligibility + row.verified;
    const metaRow = meta.funnel?.[row.source];
    const metaMatches = !metaRow || (
      metaRow.fetched === row.fetched &&
      metaRow.duplicate === row.duplicate &&
      metaRow.stage_a_reject === row.stage_a_reject &&
      metaRow.stage_c_reject === row.stage_c_reject &&
      metaRow.check_eligibility === row.check_eligibility &&
      metaRow.verified === row.verified &&
      (metaRow.stage_a_passed === undefined || metaRow.stage_a_passed === row.stage_a_passed)
    );

    const ok = rawBalanced && stageCBalanced && metaMatches;
    const sum = row.duplicate + row.stage_a_reject + row.stage_c_reject + row.check_eligibility + row.verified;
    const statusStr = ok ? `OK (${sum})` : `FAIL`;

    if (!rawBalanced) {
      errors.push(`Row "${row.source}": raw (${row.fetched}) != dup (${row.duplicate}) + stage_a_rej (${row.stage_a_reject}) + stage_a_pass (${row.stage_a_passed})`);
    }
    if (!stageCBalanced) {
      errors.push(`Row "${row.source}": stage_a_pass (${row.stage_a_passed}) != stage_c_rej (${row.stage_c_reject}) + check (${row.check_eligibility}) + verif (${row.verified})`);
    }
    if (!metaMatches) {
      errors.push(`Row "${row.source}": JSON file counts do not match meta.funnel`);
    }

    totRaw += row.fetched;
    totDup += row.duplicate;
    totA += row.stage_a_reject;
    totAPass += row.stage_a_passed;
    totC += row.stage_c_reject;
    totChk += row.check_eligibility;
    totVer += row.verified;

    console.log(
      row.source.padEnd(20) +
      row.fetched.toString().padStart(8) +
      row.duplicate.toString().padStart(8) +
      row.stage_a_reject.toString().padStart(10) +
      row.stage_a_passed.toString().padStart(11) +
      row.stage_c_reject.toString().padStart(10) +
      row.check_eligibility.toString().padStart(8) +
      row.verified.toString().padStart(8) +
      statusStr.padStart(22)
    );
  }

  const totalRawBalanced = totRaw === totDup + totA + totAPass;
  const totalStageCBalanced = totAPass === totC + totChk + totVer;
  const totalMetaBalanced =
    totRaw === meta.total_listings_fetched &&
    totAPass === meta.stage_a_passed &&
    totVer === meta.stage_c_passed &&
    totChk === (meta.check_eligibility_count || 0) &&
    totDup + totA + totC === meta.total_rejected;

  const grandOk = totalRawBalanced && totalStageCBalanced && totalMetaBalanced && errors.length === 0;
  const grandSum = totDup + totA + totC + totChk + totVer;

  console.log('='.repeat(105));
  console.log(
    'TOTALS'.padEnd(20) +
    totRaw.toString().padStart(8) +
    totDup.toString().padStart(8) +
    totA.toString().padStart(10) +
    totAPass.toString().padStart(11) +
    totC.toString().padStart(10) +
    totChk.toString().padStart(8) +
    totVer.toString().padStart(8) +
    (grandOk ? `OK (${grandSum})` : 'FAIL').padStart(22)
  );
  console.log('============================================================================================================');

  if (meta.sources?.['lagos-seed']) {
    console.log(`Note: Non-listing watchlist seed (lagos-seed): ${meta.sources['lagos-seed'].count} companies (routed to Companies watchlist, not listings funnel).`);
  }

  if (!totalRawBalanced) errors.push(`TOTALS: raw (${totRaw}) != dup (${totDup}) + stage_a_rej (${totA}) + stage_a_pass (${totAPass})`);
  if (!totalStageCBalanced) errors.push(`TOTALS: stage_a_pass (${totAPass}) != stage_c_rej (${totC}) + check (${totChk}) + verif (${totVer})`);
  if (!totalMetaBalanced) errors.push(`TOTALS: computed totals do not match meta.json summary fields`);

  if (errors.length > 0) {
    console.error('\n❌ FUNNEL IDENTITY CHECK FAILED:');
    for (const e of errors) console.error('  - ' + e);
    process.exit(1);
  }

  console.log('\n✅ ALL ROW AND TOTAL FUNNEL IDENTITIES VERIFIED.');

  console.log('\n========================================================================');
  console.log('REJECTION BREAKDOWN ACROSS ALL SOURCES');
  console.log('========================================================================');
  for (const [code, count] of Object.entries(meta.rejected_counts || {})) {
    console.log(`  - ${code.padEnd(30)} : ${count}`);
  }
}

runReport();
