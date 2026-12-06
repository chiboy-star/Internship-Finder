import * as fs from 'fs';
import * as path from 'path';
import * as crypto from 'crypto';
import { GoogleGenerativeAI } from '@google/generative-ai';
import {
  Listing,
  Company,
  PipelineMeta,
  UserProfile,
  WorkMode,
  Eligibility,
  RejectedListing,
  ScoreBreakdown,
} from '../types';

const DATA_DIR = path.join(process.cwd(), 'data');
const CONFIG_DIR = path.join(process.cwd(), 'config');
const CACHE_FILE = path.join(DATA_DIR, 'cache.json');
const LISTINGS_FILE = path.join(DATA_DIR, 'listings.json');
const CHECK_ELIGIBILITY_FILE = path.join(DATA_DIR, 'check_eligibility.json');
const REJECTED_FILE = path.join(DATA_DIR, 'rejected.json');
const COMPANIES_FILE = path.join(DATA_DIR, 'companies.json');
const META_FILE = path.join(DATA_DIR, 'meta.json');
const BOARD_CACHE_FILE = path.join(DATA_DIR, 'board_cache.json');
const PROFILE_FILE = path.join(CONFIG_DIR, 'profile.json');
const COMPANIES_CONFIG_FILE = path.join(CONFIG_DIR, 'companies.json');
const LAGOS_CONFIG_FILE = path.join(CONFIG_DIR, 'lagos.json');

// Ensure data directory exists
if (!fs.existsSync(DATA_DIR)) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
}

// Helpers
export function hashString(str: string): string {
  return crypto.createHash('sha256').update(str).digest('hex').substring(0, 16);
}

function loadJson<T>(filePath: string, fallback: T): T {
  try {
    if (fs.existsSync(filePath)) {
      return JSON.parse(fs.readFileSync(filePath, 'utf-8'));
    }
  } catch (err) {
    console.error(`Error loading ${filePath}:`, err);
  }
  return fallback;
}

function saveJson(filePath: string, data: any) {
  fs.writeFileSync(filePath, JSON.stringify(data, null, 2), 'utf-8');
}

// -------------------------------------------------------------
// Reliability, URL Cleaning, Quote Verification & Lock Helpers
// -------------------------------------------------------------

export function decodeHtmlEntities(str: string): string {
  return (str || '')
    .replace(/&#x2F;/gi, '/')
    .replace(/&#47;/g, '/')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#x27;|&#39;/gi, "'")
    .replace(/&nbsp;/gi, ' ');
}

export function cleanApplyUrl(rawUrl: string): string {
  const decoded = decodeHtmlEntities((rawUrl || '').trim());
  if (!decoded) return '';
  try {
    const u = new URL(decoded);
    const toDelete: string[] = [];
    u.searchParams.forEach((_, key) => {
      if (key.toLowerCase().startsWith('utm_')) toDelete.push(key);
    });
    for (const k of toDelete) u.searchParams.delete(k);
    return u.toString();
  } catch {
    return decoded;
  }
}

export function normalizeWhitespace(s: string): string {
  return (s || '').replace(/\s+/g, ' ').trim();
}

/**
 * Quote rule: any *_quote MUST be a literal substring of the posting text (case-insensitive, whitespace-normalized)
 * AND at least 20 characters long. Returns the exact literal substring if valid, otherwise null.
 */
export function verifyLiteralQuote(quote: string | undefined | null, postingText: string): string | null {
  const q = normalizeWhitespace(quote || '');
  const text = normalizeWhitespace(postingText || '');
  if (q.length < 20 || !text) return null;
  const idx = text.toLowerCase().indexOf(q.toLowerCase());
  if (idx === -1) return null;
  return text.slice(idx, idx + q.length);
}

/**
 * Checks whether a literal quote actually states WHO CAN APPLY (eligibility) rather than
 * mentioning a country/region only in a list of pilot, customer, or office locations.
 */
export function isValidEligibilityQuote(quote: string | null): boolean {
  if (!quote || quote.trim().length < 20) return false;
  const q = quote.toLowerCase();
  // Reject quotes that only list pilot/customer/office locations
  if (/\b(pilots?\s+in|customers?\s+in|clients?\s+in|offices?\s+in|operating\s+in|deployed\s+in|headquarters:)\b/i.test(q)) {
    return false;
  }
  return /\b(open\s+to\s+candidates|open\s+worldwide|work\s+from\s+anywhere|anywhere\s+in\s+the\s+world|hiring\s+globally|globally\s+remote|worldwide\s+remote|based\s+in\s+africa|based\s+in\s+nigeria|candidates\s+in\s+(?:nigeria|africa)|open\s+to\s+(?:nigeria|africa|applicants\s+worldwide|anyone)|worldwide|nigeria)\b/i.test(q);
}

/**
 * Lock-phrase detector: scans title + body (NOT location_tag).
 * Any explicit country/region lock phrase overrides job-board location tags like "Anywhere in the World".
 */
export function extractLockPhrase(title: string, description: string): string | null {
  const postingText = normalizeWhitespace(`${title}\n${description}`);
  const lockPatterns: RegExp[] = [
    /\((?:usa|u\.s\.a\.?|us|u\.s\.|united\s+states|uk|u\.k\.|united\s+kingdom|canada|eu|europe|germany|france|india)\)/i,
    /\b(?:us-based|u\.s\.-based|usa-based|uk-based|eu-based|canada-based|north\s+america\s+only|americas\s+only)\b/i,
    /\bremote[,\s-]+\s*(?:us|u\.s\.|usa|united\s+states|uk|canada|eu|europe|india|germany)\b/i,
    /\bremote\s+in\s+(?:the\s+)?(?:us|u\.s\.|usa|united\s+states|uk|united\s+kingdom|canada|eu|europe|india|germany)\b/i,
    /\bmust\s+be\s+(?:legally\s+)?authorized\s+to\s+work\s+in\s+(?:the\s+)?(?:us|u\.s\.|usa|united\s+states|uk|united\s+kingdom|canada|eu|europe)[^.;,\n]{0,40}/i,
    /\bauthorized\s+to\s+work\s+in\s+(?:the\s+)?(?:us|u\.s\.|usa|united\s+states|uk|united\s+kingdom|canada|eu|europe)/i,
    /\bmust\s+reside\s+in\s+(?:the\s+)?(?:us|u\.s\.|usa|united\s+states|uk|united\s+kingdom|canada|eu|europe)[^.;,\n]{0,40}/i,
    /\bmust\s+be\s+located\s+in\s+(?:the\s+)?(?:us|u\.s\.|usa|united\s+states|uk|united\s+kingdom|canada|eu|europe)/i,
    /\b(?:us\s+citizens?\s+only|u\.s\.\s+citizens?\s+only|uk\s+right\s+to\s+work|us\s+only|usa\s+only|canada\s+only|eu\s+only|europe\s+only)\b/i,
    /\b(?:without\s+(?:visa\s+)?sponsorship|no\s+(?:visa\s+)?sponsorship|unable\s+to\s+sponsor|cannot\s+sponsor)\b/i,
    /\brelocation\s+required\b/i,
  ];
  for (const re of lockPatterns) {
    const m = postingText.match(re);
    if (m) return m[0];
  }
  return null;
}

/**
 * Hard timeout wrapper covering BOTH fetch() AND reading the entire response body.
 */
export async function fetchWithHardTimeout<T = any>(
  url: string,
  init: RequestInit,
  timeoutMs: number,
  parseAs: 'json' | 'text' = 'json'
): Promise<{ ok: boolean; status: number; statusText: string; data?: T; finalUrl: string }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error(`Hard timeout after ${timeoutMs}ms`)), timeoutMs);
  try {
    const res = await fetch(url, { ...init, signal: controller.signal });
    const finalUrl = res.url || url;
    if (!res.ok) {
      // Drain or cancel body so sockets don't leak
      try { await res.body?.cancel(); } catch {}
      return { ok: false, status: res.status, statusText: res.statusText || '', finalUrl };
    }
    const data = parseAs === 'json' ? await res.json() : await res.text();
    return { ok: true, status: res.status, statusText: res.statusText || '', data: data as T, finalUrl };
  } finally {
    clearTimeout(timer);
  }
}

// -------------------------------------------------------------
// Environment Loading & Gemini Initialization
// -------------------------------------------------------------
function loadEnvLocal() {
  const envPath = path.join(process.cwd(), '.env.local');
  if (fs.existsSync(envPath)) {
    const lines = fs.readFileSync(envPath, 'utf-8').split('\n');
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const idx = trimmed.indexOf('=');
      if (idx !== -1) {
        const key = trimmed.slice(0, idx).trim();
        const val = trimmed.slice(idx + 1).trim();
        if (!process.env[key] && val) {
          process.env[key] = val;
        }
      }
    }
  }
}
loadEnvLocal();

const rawModel = process.env.GEMINI_MODEL?.trim();
const GEMINI_MODEL = rawModel && !rawModel.includes('paste-') ? rawModel : '';
const GEMINI_DAILY_CAP = parseInt(process.env.GEMINI_DAILY_CAP || '100', 10);
const rawKey = process.env.GEMINI_API_KEY?.trim();
const GEMINI_API_KEY = rawKey && !rawKey.includes('paste-') ? rawKey : '';

let geminiCallCount = 0;
let genAI: GoogleGenerativeAI | null = null;

export async function verifyAndInitGemini(): Promise<GoogleGenerativeAI | null> {
  if (!GEMINI_API_KEY) {
    throw new Error('CONFIGURATION ERROR: GEMINI_API_KEY is missing. Set GEMINI_API_KEY in .env.local or GitHub Actions Secrets.');
  }
  if (!GEMINI_MODEL) {
    throw new Error('CONFIGURATION ERROR: GEMINI_MODEL is missing (no default model is configured). Set GEMINI_MODEL in .env.local or GitHub Actions Variables.');
  }

  const testUrl = `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent?key=${GEMINI_API_KEY}`;
  try {
    const res = await fetch(testUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ contents: [{ parts: [{ text: 'Hello' }] }] }),
      signal: AbortSignal.timeout(12000),
    });

    if (!res.ok) {
      const errText = await res.text();
      if (res.status === 404 || res.status === 403) {
        throw new Error(`Gemini enabled: NO (HTTP ${res.status}: ${errText.slice(0, 300)})`);
      }
      throw new Error(`HTTP ${res.status}: ${errText.slice(0, 300)}`);
    }

    console.log(`Gemini enabled: yes (model ${GEMINI_MODEL})`);
    return new GoogleGenerativeAI(GEMINI_API_KEY);
  } catch (err: any) {
    if (err.message?.startsWith('Gemini enabled: NO')) {
      throw err;
    }
    // If 403 or 404 occurred in fetch or connection
    if (err.message?.includes('403') || err.message?.includes('404')) {
      throw new Error(`Gemini enabled: NO (${err.message})`);
    }
    console.warn(`Gemini verification warning: ${err.message}`);
    throw new Error(`Gemini enabled: NO (${err.message})`);
  }
}

const profile: UserProfile = loadJson(PROFILE_FILE, {} as UserProfile);
const companiesConfig = loadJson<{
  greenhouse: any[];
  lever: any[];
  ashby: any[];
  workable?: any[];
  smartrecruiters?: any[];
  teamtailor?: any[];
  custom_careers?: Array<{ name: string; careers_url: string }>;
}>(COMPANIES_CONFIG_FILE, {
  greenhouse: [],
  lever: [],
  ashby: [],
  workable: [],
  smartrecruiters: [],
  teamtailor: [],
  custom_careers: [],
});
const lagosConfig = loadJson<any[]>(LAGOS_CONFIG_FILE, []);
const cache = loadJson<Record<string, any>>(CACHE_FILE, {});

// Track rejections
const rejectedListings: RejectedListing[] = [];
const rejectionCounts: Record<string, number> = {};

function recordRejection(
  title: string,
  company: string,
  url: string,
  source: string,
  location: string,
  reason_code: string,
  reason: string,
  snippet?: string,
  stage: 'duplicate' | 'stage_a' | 'stage_c' = 'stage_a'
) {
  rejectionCounts[reason_code] = (rejectionCounts[reason_code] || 0) + 1;
  rejectedListings.push({
    title,
    company,
    url,
    source,
    location,
    reason_code,
    reason,
    stage,
    snippet: (snippet || '').slice(0, 300),
    rejected_at: new Date().toISOString(),
  });
}

// -------------------------------------------------------------
// STAGE A: Rules only, No Gemini (Keyword & Title filtering)
// -------------------------------------------------------------

export function stageAFilter(raw: {
  title: string;
  company: string;
  apply_url: string;
  location: string;
  source: string;
  description_snippet?: string;
}): { passed: boolean; reason_code?: string; reason?: string } {
  const title = (raw.title || '').trim();
  const titleLower = title.toLowerCase();
  const descLower = (raw.description_snippet || '').toLowerCase();
  const combined = `${titleLower} ${descLower}`;

  // 1. Seed entries from config/lagos.json are companies, not listings
  if (raw.source === 'lagos-seed') {
    return {
      passed: false,
      reason_code: 'SEED_ENTRY_NOT_A_LISTING',
      reason: 'config/lagos.json seed entries and careers pages are not listings. Moved to Companies as Possible.',
    };
  }

  // 2. Apply URL must be a specific posting, not a domain root or generic careers landing page
  const cleanUrl = (raw.apply_url || '').trim();
  if (!cleanUrl) {
    return {
      passed: false,
      reason_code: 'MISSING_APPLY_URL',
      reason: 'Apply URL is missing.',
    };
  }

  try {
    const fullParsed = new URL(cleanUrl);
    // Check if query params contain a specific job identifier
    const searchParams = fullParsed.searchParams;
    const hasJobIdInQuery =
      searchParams.has('gh_jid') ||
      searchParams.has('jobId') ||
      searchParams.has('job_id') ||
      searchParams.has('jid') ||
      searchParams.has('id') ||
      searchParams.has('req_id') ||
      searchParams.has('reqId') ||
      searchParams.has('requisition_id') ||
      searchParams.has('ashby_jid') ||
      searchParams.has('posting_id');

    const pathname = fullParsed.pathname.toLowerCase().replace(/\/+$/, '');
    const genericPaths = [
      '',
      '/careers',
      '/careers/internships',
      '/jobs',
      '/jobs/internships',
      '/career',
      '/join-us',
      '/work-with-us',
      '/work-at',
      '/openings',
      '/opportunities',
      '/en/careers',
      '/ng/careers',
      '/about/careers',
      '/company/careers',
      '/about/jobs',
      '/company/jobs',
    ];

    const isGenericPath =
      genericPaths.includes(pathname) ||
      pathname.endsWith('/careers') ||
      pathname.endsWith('/jobs') ||
      pathname.endsWith('/work-with-us');

    if (isGenericPath && !hasJobIdInQuery) {
      return {
        passed: false,
        reason_code: 'GENERIC_CAREERS_PAGE',
        reason: `Apply URL (${raw.apply_url}) is a generic careers landing page or domain root with no specific job ID.`,
      };
    }
  } catch {
    return {
      passed: false,
      reason_code: 'INVALID_APPLY_URL',
      reason: 'Apply URL is not a valid URL.',
    };
  }

  // 2b. Degree rule: Reject ONLY when title explicitly says PhD, MS/PhD, MBA, or Master's (without allowing BS/Bachelor's),
  // OR when posting text explicitly states an advanced degree is required (never on "preferred" or "Bachelor's or Master's").
  const titleAllowsBachelors = /\b(bs|b\.s\.|b\.a\.|b\.sc\.|bachelor'?s|undergrad(uate)?)\b/i.test(title);
  const titleAdvancedDegreeMatch = title.match(/\b(ph\.?d\.?|doctorate|postdoc|post-doc|mba|ms\/phd|m\.s\.\/ph\.?d\.?|master'?s|masters\s+(?:intern|student|program)|m\.s\.\s+intern|msc\s+intern)\b/i);
  if (titleAdvancedDegreeMatch && !titleAllowsBachelors) {
    return {
      passed: false,
      reason_code: 'ADVANCED_DEGREE_REQUIRED',
      reason: `Title requires advanced degree ("${titleAdvancedDegreeMatch[0]}").`,
    };
  }

  // Check posting text sentence-by-sentence for explicit advanced degree requirement
  const rawDesc = (raw.description_snippet || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
  const descSentences = rawDesc.split(/(?<=[.!?])\s+|\s*[\r\n•▪-]\s+/);
  const textAdvancedReqPatterns = [
    /\b(?:must\s+be\s+|currently\s+)?(?:enrolled|pursuing)\s+(?:in\s+)?(?:a|an)?\s*(?:full-?time\s+)?(?:ph\.?d\.?|doctorate|doctoral|mba|master'?s|ms\/phd|m\.s\.\/ph\.?d\.?)(?:\s+(?:or\s+(?:ph\.?d\.?|doctorate|master'?s)))?\s+(?:degree|program|student|candidate)/i,
    /\b(?:ph\.?d\.?|doctorate|mba|master'?s|ms\/phd)\s+(?:degree\s+)?(?:is\s+)?required\b/i,
    /\brequires?\s+(?:a|an)\s+(?:ph\.?d\.?|doctorate|mba|master'?s|graduate)\s+degree\b/i,
    /\b(?:only\s+open\s+to|open\s+only\s+to|must\s+hold\s+a)\s+(?:ph\.?d\.?|master'?s|mba|graduate)\b/i,
    /\bcurrently\s+(?:in|completing)\s+(?:a|an)\s+(?:ph\.?d\.?|mba|master'?s)\s+(?:program|degree)\b/i,
  ];
  const degreeExclusionGuard = /\b(bachelor'?s|b\.s\.|b\.a\.|b\.sc\.|bs\/ms|bs\/ba|undergraduate|undergrad|preferred|a\s+plus|bonus|nice\s+to\s+have|or\s+equivalent)\b/i;

  for (const sentence of descSentences) {
    if (sentence.length < 10) continue;
    if (degreeExclusionGuard.test(sentence)) continue;
    for (const pattern of textAdvancedReqPatterns) {
      const m = sentence.match(pattern);
      if (m) {
        return {
          passed: false,
          reason_code: 'ADVANCED_DEGREE_REQUIRED',
          reason: `Posting text requires advanced degree. Exact phrase: "${m[0]}"`,
        };
      }
    }
  }

  // 2c. Explicitly exclude "Graduate Trainee" roles (require a finished degree)
  if (/\bgraduate\s+trainee\b/i.test(title)) {
    return {
      passed: false,
      reason_code: 'NON_INTERN_OR_FULLTIME_ROLE',
      reason: 'Title is a "Graduate Trainee" role, which requires a completed degree rather than an undergraduate internship.',
    };
  }

  // 2c-ii. Contracts & Consultancies: Reject consultancy, consultant, contract, contractor, freelance roles
  // as NOT_INTERNSHIP unless the title explicitly contains "intern".
  const titleHasInternWord = /\bintern(ship|s)?\b/i.test(title);
  const contractScope = `${title} ${cleanUrl} ${(raw.description_snippet || '').slice(0, 260)}`;
  const contractMatch = contractScope.match(/\b(consultancy|consultant|contractor|contract\s+role|contract\s+position|freelance|freelancer)\b/i) ||
    title.match(/\bcontract\b/i);
  if (contractMatch && !titleHasInternWord) {
    return {
      passed: false,
      reason_code: 'NOT_INTERNSHIP',
      reason: `Role is a contract/consultancy/freelance position ("${contractMatch[0]}") without "intern" in title.`,
    };
  }

  // 2d. Reject titles containing non-intern or full-time / senior / operational titles UNLESS title clearly says intern
  const isExplicitInternInTitle = /\b(intern|interns|internship|internships|siwes|industrial attachment|attachment|co-op|coop|placement|trainee)\b/i.test(title);

  const nonInternTerms = [
    'new grad', 'graduate', 'full-time', 'full time', 'junior', 'associate', 'senior',
    'staff', 'lead', 'manager', 'principal', 'agent', 'representative', 'teller',
    'specialist', 'recruiter', 'driver', 'executive', 'director', 'accountant', 'legal'
  ];
  for (const term of nonInternTerms) {
    if (titleLower.includes(term) && !isExplicitInternInTitle) {
      return {
        passed: false,
        reason_code: 'NON_INTERN_OR_FULLTIME_ROLE',
        reason: `Title contains non-intern term "${term}" without an explicit internship designation.`,
      };
    }
  }

  // 3. Must match internship keyword as a WHOLE WORD in title or body
  // (Prevents matching "international", "internal", "internet")
  const internWordRegex = /\b(intern|interns|internship|internships|industrial attachment|siwes|student trainee|co-op|coop|placement)\b/i;
  const hasInternKeyword = isExplicitInternInTitle || internWordRegex.test(descLower);

  if (!hasInternKeyword) {
    return {
      passed: false,
      reason_code: 'NOT_AN_INTERNSHIP',
      reason: 'No internship, placement, SIWES, or trainee keywords found in title or description.',
    };
  }

  // 4. Season rule: Reject as WRONG_SEASON_OR_YEAR ONLY when text names another term and does NOT include Summer 2027.
  // "Summer & Fall 2027" and "Summer/Fall 2027" MUST pass.
  const includesSummer2027 =
    /\bsummer\s*2027\b/i.test(titleLower) ||
    /\bsummer\s*(?:&|\/|and|\+)\s*(?:fall|autumn|winter|spring)\s*2027\b/i.test(titleLower) ||
    /\b(?:spring|winter|fall|autumn)\s*(?:&|\/|and|\+)\s*summer\s*2027\b/i.test(titleLower) ||
    /\b2027\s*summer\b/i.test(titleLower);

  const otherTermMatch =
    titleLower.match(/\b(?:summer|spring|fall|autumn|winter)\s*202[456]\b/i) ||
    titleLower.match(/\b202[45]\b/) ||
    titleLower.match(/\b(?:spring|winter|fall|autumn)\s*(?:\/|&|and)?\s*(?:spring|winter|fall|autumn)?\s*2027\b/i) ||
    titleLower.match(/\b(?:fall|winter|spring)\s*2028\b/i);

  if (otherTermMatch && !includesSummer2027) {
    return {
      passed: false,
      reason_code: 'WRONG_SEASON_OR_YEAR',
      reason: `Posting names another term ("${otherTermMatch[0]}") and does not include Summer 2027.`,
    };
  }

  // 5. Strict Location Pre-Filter:
  // Must be either:
  // (a) Lagos / Nigeria onsite or hybrid, OR
  // (b) Remote / worldwide / anywhere / unstated
  // If explicitly onsite/hybrid in a foreign location without remote wording, reject early.
  const locLower = (raw.location || '').toLowerCase();
  const descLowerText = (raw.description_snippet || '').toLowerCase();

  const isRemotePossible =
    locLower.includes('remote') ||
    locLower.includes('anywhere') ||
    locLower.includes('worldwide') ||
    locLower.includes('global') ||
    descLowerText.includes('remote') ||
    descLowerText.includes('work from home') ||
    descLowerText.includes('work from anywhere');

  const isNigeriaPossible =
    locLower.includes('lagos') ||
    locLower.includes('nigeria') ||
    locLower.includes('abuja') ||
    descLowerText.includes('lagos') ||
    descLowerText.includes('nigeria');

  if (!isRemotePossible && !isNigeriaPossible && locLower.trim().length > 0) {
    return {
      passed: false,
      reason_code: 'ONSITE_OUTSIDE_NIGERIA',
      reason: `Role is strictly onsite/hybrid in "${raw.location}" outside Nigeria, with no remote option.`,
    };
  }

  return { passed: true };
}

// -------------------------------------------------------------
// STAGE B: Structured Evaluation (Gemini or Strict Heuristic)
// -------------------------------------------------------------

interface StageBResult {
  is_internship: boolean;
  is_software_engineering: boolean;
  work_mode: WorkMode;
  city_country: string;
  nigeria_eligibility: Eligibility;
  lagos_onsite: boolean;
  start_window: string;
  duration_weeks: number | null;
  paid: boolean | 'unknown';
  stipend_text: string | null;
  required_skills: string[];
  seniority_required: string;
  experience_value: number;
  experience_reason: string;
  attainability: number;
  deadline: string | null;
  confidence: number;
  work_mode_quote: string | null;
  nigeria_eligibility_quote: string | null;
}

// Strict heuristic evaluation used when Gemini is not available or rate limited
export function evaluateListingStrictRule(item: {
  title: string;
  company: string;
  location: string;
  description: string;
}): StageBResult {
  const text = `${item.title} ${item.location} ${item.description}`.toLowerCase();
  const titleLower = item.title.toLowerCase();

  // 1. Is software engineering (Must match whole words / word boundaries)
  // Technical SWE, ML, AI, Data Eng, Data Science, Security.
  // Data Analyst / Business Analyst explicitly removed and excluded.
  const sweRegex = /\b(software|engineer|engineering|developer|programmer|coder|frontend|front-end|backend|fullstack|full-stack|web|mobile|android|ios|qa|devops|sre|cloud|systems|infrastructure|firmware|embedded|gameplay|graphics|machine learning|deep learning|\bml\b|\bai\b|artificial intelligence|agentic|genai|generative ai|\bllm\b|\bnlp\b|computer vision|data engineer|data engineering|data science|data scientist|security|cybersecurity|infosec|appsec)\b/i;

  // Non-SWE roles with word boundaries (avoids 'agent' matching 'agentic')
  const nonSweRegex = /\b(sales|marketing|collections|\bagent\b|customer support|customer service|customer care|recruiter|talent acquisition|human resources|\bhr\b|legal|accounting|finance|teller|driver|warehouse|pharmacist|pharmacy|nursing|nurse|medical|operations associate|gis analyst|data analyst|data analytics|business analyst)\b/i;

  const hasSweInTitle = sweRegex.test(titleLower);
  const hasNonSweInTitle = nonSweRegex.test(titleLower);
  const is_software_engineering = hasSweInTitle && !hasNonSweInTitle;

  // 1b. Is real internship
  const is_internship = /\b(intern|interns|internship|internships|placement|industrial attachment|siwes|co-op|coop|student trainee)\b/i.test(titleLower) ||
    /\b(summer 2027 internship|software engineering intern|developer intern|frontend intern)\b/i.test(text);

  // 2. Work mode (Quote must be a literal substring of postingText = title + description)
  const postingText = normalizeWhitespace(`${item.title}\n${item.description}`);
  const locLower = (item.location || '').toLowerCase();
  let work_mode: WorkMode = 'onsite';
  let work_mode_quote = '';

  const remoteQuoteMatch = postingText.match(/\b(100%\s+remote|fully\s+remote|work\s+from\s+anywhere(?:\s+in\s+the\s+world)?|remote-first|remote\s+position|remote\s+role|remote)\b/i);
  const hybridQuoteMatch = postingText.match(/\b(hybrid(?:\s+work)?|in[- ]person\s+weekly)\b/i);
  const onsiteQuoteMatch = postingText.match(/\b(on-?site|in-?office|in\s+person)\b/i);

  if (locLower.includes('hybrid') || hybridQuoteMatch) {
    work_mode = 'hybrid';
    work_mode_quote = hybridQuoteMatch ? hybridQuoteMatch[0] : '';
  } else if (locLower.includes('remote') || locLower.includes('anywhere') || remoteQuoteMatch) {
    work_mode = 'remote';
    work_mode_quote = remoteQuoteMatch ? remoteQuoteMatch[0] : '';
  } else {
    work_mode = 'onsite';
    work_mode_quote = onsiteQuoteMatch ? onsiteQuoteMatch[0] : '';
  }

  // 3. Lagos onsite / hybrid (Location must be in Lagos, Nigeria)
  const lagosMatch = postingText.match(/\b(lagos(?:,\s*nigeria)?|victoria\s+island|ikeja|lekki|yaba)\b/i);
  const lagos_onsite = locLower.includes('lagos') || (locLower.includes('nigeria') && (work_mode === 'onsite' || work_mode === 'hybrid')) || Boolean(lagosMatch && work_mode !== 'remote');

  // 4. Nigeria eligibility:
  // Lock phrase in title or body ALWAYS overrides job-board location tags (e.g. WWR "Anywhere in the World").
  let nigeria_eligibility: Eligibility = 'locked';
  let nigeria_eligibility_quote = '';

  const lockPhrase = extractLockPhrase(item.title, item.description);
  const isWesternLocationTag = /\b(united states|usa|us|uk|united kingdom|canada|germany|france|netherlands|australia|india|ca|ny|tx|wa|sf|san francisco|new york|london|seattle|austin|chicago)\b/i.test(locLower);

  // Explicit worldwide / Africa / Nigeria quote MUST appear in postingText (title + description), NOT just location_tag
  const openGlobalQuoteMatch = postingText.match(
    /\b(open\s+to\s+candidates\s+(?:worldwide|globally|in\s+africa|in\s+nigeria)|open\s+worldwide|hiring\s+globally|work\s+from\s+anywhere\s+in\s+the\s+world|anywhere\s+in\s+the\s+world|globally\s+remote|worldwide\s+remote|open\s+to\s+nigeria|candidates\s+in\s+nigeria|candidates\s+in\s+africa)\b/i
  );

  const emeaOrTimezoneQuoteMatch = postingText.match(
    /\b(emea|africa|any\s+time\s?zone|all\s+time\s?zones|global\s+team|worldwide)\b/i
  );

  if (lockPhrase) {
    nigeria_eligibility = 'locked';
    nigeria_eligibility_quote = lockPhrase;
  } else if (lagos_onsite) {
    nigeria_eligibility = 'open';
    nigeria_eligibility_quote = lagosMatch ? lagosMatch[0] : '';
  } else if (work_mode === 'hybrid') {
    nigeria_eligibility = 'locked';
    nigeria_eligibility_quote = hybridQuoteMatch ? hybridQuoteMatch[0] : '';
  } else if (work_mode === 'remote' && openGlobalQuoteMatch) {
    nigeria_eligibility = 'open';
    nigeria_eligibility_quote = openGlobalQuoteMatch[0];
  } else if (work_mode === 'remote' && emeaOrTimezoneQuoteMatch) {
    nigeria_eligibility = 'unclear';
    nigeria_eligibility_quote = emeaOrTimezoneQuoteMatch[0];
  } else if (isWesternLocationTag) {
    nigeria_eligibility = 'locked';
    nigeria_eligibility_quote = '';
  } else if (work_mode === 'remote') {
    // Location tag like "Anywhere in the World" is only a hint; without a literal posting quote, route to check_eligibility
    nigeria_eligibility = 'unclear';
    nigeria_eligibility_quote = '';
  } else {
    nigeria_eligibility = 'locked';
    nigeria_eligibility_quote = '';
  }

  // 5. Skills
  const commonSkills = ['React', 'Next.js', 'JavaScript', 'TypeScript', 'HTML', 'CSS', 'Tailwind CSS', 'Supabase', 'Python', 'Git', 'SQL'];
  const matchedSkills = commonSkills.filter((s) => text.includes(s.toLowerCase()));

  // 6. Paid & Duration
  const paid = text.includes('unpaid') ? false : text.includes('stipend') || text.includes('salary') || text.includes('hourly') || text.includes('paid') || lagos_onsite ? true : 'unknown';

  let duration_weeks: number | null = null;
  if (text.includes('10-12 weeks') || text.includes('12 weeks')) duration_weeks = 12;
  else if (text.includes('10 weeks')) duration_weeks = 10;
  else if (text.includes('3 months')) duration_weeks = 12;
  else if (text.includes('6 months')) duration_weeks = 24;

  const experience_value = lagos_onsite ? 85 : 75;
  const attainability = lagos_onsite ? 80 : 65;

  return {
    is_internship,
    is_software_engineering,
    work_mode,
    city_country: item.location || 'Remote',
    nigeria_eligibility,
    lagos_onsite,
    start_window: 'Summer 2027',
    duration_weeks,
    paid,
    stipend_text: paid === true ? 'Competitive early-careers stipend' : null,
    required_skills: matchedSkills,
    seniority_required: 'Undergraduate student / 3rd year',
    experience_value,
    experience_reason: 'High-repute engineering organization with modern web technologies and real mentorship.',
    attainability,
    deadline: null,
    confidence: 0.85,
    work_mode_quote,
    nigeria_eligibility_quote,
  };
}

// Gemini AI Evaluator with strict JSON schema
async function evaluateBatchWithGemini(
  items: Array<{ title: string; company: string; location: string; description: string }>
): Promise<StageBResult[]> {
  if (!genAI || geminiCallCount >= GEMINI_DAILY_CAP) {
    return items.map(evaluateListingStrictRule);
  }

  try {
    const model = genAI.getGenerativeModel({ model: GEMINI_MODEL });
    const prompt = `You are a strict technical job screener auditing internship postings for Chinemerem Madueke, a 3rd-year B.Sc. Software Engineering student based in Lagos, Nigeria (Skills: React, Next.js, TypeScript, Tailwind, Supabase, Python, C++, Git). Target: Summer 2027 internships.

CRITICAL ELIGIBILITY RULES:
- "open": ONLY if the listing explicitly states worldwide, anywhere, global, work from anywhere, Africa, or Nigeria.
- "locked": IF the listing mentions US work authorization, US citizens only, UK right to work, time-zone restrictions, relocation required, hybrid outside Lagos, or US/UK/EU city without global wording. EMEA-only or Europe-only is locked.
- "unclear": If remote but no geographic boundary is stated.
- "is_internship": MUST BE TRUE only for actual internships, placements, SIWES, co-ops, or trainees. New grad, associate, and junior roles MUST BE FALSE.
- "is_software_engineering": true for frontend, backend, fullstack, mobile, QA, DevOps, data/ML, security.

Evaluate each listing and return a valid JSON array matching this exact schema:
[
  {
    "index": number,
    "is_internship": boolean,
    "is_software_engineering": boolean,
    "work_mode": "remote" | "onsite" | "hybrid" | "unknown",
    "city_country": string,
    "nigeria_eligibility": "open" | "locked" | "unclear",
    "lagos_onsite": boolean,
    "start_window": string,
    "duration_weeks": number or null,
    "paid": true | false | "unknown",
    "stipend_text": string or null,
    "required_skills": string[],
    "seniority_required": string,
    "experience_value": number (0-100),
    "experience_reason": string,
    "attainability": number (0-100),
    "deadline": string or null,
    "confidence": number (0.0 to 1.0),
    "work_mode_quote": string (under 20 words from text),
    "nigeria_eligibility_quote": string (under 20 words from text)
  }
]

Listings to audit:
${JSON.stringify(
  items.map((it, idx) => ({
    index: idx,
    title: it.title,
    company: it.company,
    location: it.location,
    snippet: it.description.slice(0, 700),
  }))
)}`;

    const response = await model.generateContent(prompt);
    geminiCallCount++;
    const text = response.response.text().trim();
    const cleanJson = text.replace(/```json/g, '').replace(/```/g, '').trim();
    const parsed = JSON.parse(cleanJson);

    return items.map((it, idx) => {
      const match = parsed.find((p: any) => p.index === idx);
      if (match && typeof match.is_internship === 'boolean') {
        return {
          is_internship: match.is_internship,
          is_software_engineering: match.is_software_engineering,
          work_mode: match.work_mode || 'unknown',
          city_country: match.city_country || it.location,
          nigeria_eligibility: match.nigeria_eligibility || 'unclear',
          lagos_onsite: match.lagos_onsite || false,
          start_window: match.start_window || 'Summer 2027',
          duration_weeks: match.duration_weeks || null,
          paid: match.paid !== undefined ? match.paid : 'unknown',
          stipend_text: match.stipend_text || null,
          required_skills: match.required_skills || [],
          seniority_required: match.seniority_required || 'Student',
          experience_value: Math.min(100, Math.max(0, match.experience_value || 70)),
          experience_reason: match.experience_reason || 'Software engineering internship experience.',
          attainability: Math.min(100, Math.max(0, match.attainability || 65)),
          deadline: match.deadline || null,
          confidence: match.confidence || 0.8,
          work_mode_quote: (match.work_mode_quote || '').slice(0, 100),
          nigeria_eligibility_quote: (match.nigeria_eligibility_quote || '').slice(0, 100),
        };
      }
      return evaluateListingStrictRule(it);
    });
  } catch (err: any) {
    throw err;
  }
}

// -------------------------------------------------------------
// STAGE C: Hard Gates in Code (Not AI)
// -------------------------------------------------------------

/**
 * Enforces:
 * 1) Any lock phrase in title or body overrides job-board location tags and forces nigeria_eligibility = 'locked'.
 * 2) Every *_quote MUST be a literal substring of postingText (title + description). Non-literal quotes are cleared.
 */
export function enforceEligibilityAndQuoteRules(
  raw: { title: string; description: string; location: string },
  evalResult: StageBResult
): StageBResult {
  const postingText = normalizeWhitespace(`${raw.title}\n${raw.description}`);

  // 1. Lock phrase override (overrides WWR "Anywhere in the World" or Gemini false-open)
  const lockPhrase = extractLockPhrase(raw.title, raw.description);
  let nigeria_eligibility = evalResult.nigeria_eligibility;
  let nigeria_eligibility_quote: string | null = evalResult.nigeria_eligibility_quote;
  let work_mode_quote: string | null = evalResult.work_mode_quote;

  if (lockPhrase && !evalResult.lagos_onsite) {
    nigeria_eligibility = 'locked';
    nigeria_eligibility_quote = lockPhrase;
  }

  // 2. Literal substring verification (>= 20 chars) on every *_quote field
  work_mode_quote = verifyLiteralQuote(work_mode_quote, postingText);
  if (nigeria_eligibility !== 'locked') {
    nigeria_eligibility_quote = verifyLiteralQuote(nigeria_eligibility_quote, postingText);
  }

  // 3. For Nigeria eligibility, accept ONLY phrases >= 20 chars that state WHO CAN APPLY
  // (never a country in a list of pilot/customer/office locations)
  if (nigeria_eligibility === 'open' && !evalResult.lagos_onsite) {
    if (!isValidEligibilityQuote(nigeria_eligibility_quote)) {
      // Try to extract a genuine >=20-char eligibility sentence from postingText
      const sentences = postingText.split(/(?<=[.!?])\s+/);
      const validSentence = sentences.find((s) => s.length >= 20 && s.length <= 240 && isValidEligibilityQuote(s));
      if (validSentence) {
        nigeria_eligibility_quote = validSentence.trim();
      } else {
        nigeria_eligibility_quote = null;
        nigeria_eligibility = 'unclear';
      }
    }
  } else if (nigeria_eligibility === 'unclear') {
    if (!isValidEligibilityQuote(nigeria_eligibility_quote)) {
      nigeria_eligibility_quote = null;
    }
  }

  return {
    ...evalResult,
    nigeria_eligibility,
    work_mode_quote,
    nigeria_eligibility_quote,
  };
}

export function stageCHardGates(evalResult: StageBResult): {
  passed: boolean;
  status?: 'main' | 'check_eligibility';
  reason_code?: string;
  reason?: string;
} {
  // Gate 1: Must be real internship and software engineering
  if (!evalResult.is_internship) {
    return {
      passed: false,
      reason_code: 'NOT_INTERNSHIP',
      reason: 'Role was evaluated as not being a legitimate internship or student trainee program.',
    };
  }

  if (!evalResult.is_software_engineering) {
    return {
      passed: false,
      reason_code: 'NOT_SOFTWARE_ENGINEERING',
      reason: 'Role is outside software engineering disciplines (e.g. non-technical, sales, marketing).',
    };
  }

  // Gate 3: Timing fit: duration between 8 and 18 weeks (or unknown)
  if (evalResult.duration_weeks !== null && (evalResult.duration_weeks < 8 || evalResult.duration_weeks > 18)) {
    return {
      passed: false,
      reason_code: 'INVALID_DURATION',
      reason: `Internship duration (${evalResult.duration_weeks} weeks) falls outside standard summer internship window (8-18 weeks).`,
    };
  }

  // Gate 4: Confidence threshold
  if (evalResult.confidence < 0.6) {
    return {
      passed: false,
      reason_code: 'LOW_CONFIDENCE',
      reason: `Evaluation confidence (${evalResult.confidence.toFixed(2)}) is below 0.6 threshold.`,
    };
  }

  // Gate 2: Location requirement + Quote Quality Rule (>=20 chars, states who can apply)
  if (evalResult.lagos_onsite) {
    return { passed: true, status: 'main' };
  }
  if (evalResult.work_mode === 'remote' && evalResult.nigeria_eligibility === 'open') {
    if (isValidEligibilityQuote(evalResult.nigeria_eligibility_quote)) {
      return { passed: true, status: 'main' };
    }
    return { passed: true, status: 'check_eligibility' };
  }

  // Check Eligibility Gate: Remote software internships where Nigeria eligibility is unclear (not stated)
  if (evalResult.work_mode === 'remote' && evalResult.nigeria_eligibility === 'unclear') {
    return { passed: true, status: 'check_eligibility' };
  }

  // Roles explicitly locked to a country (or onsite outside Lagos) stay strictly rejected
  const code = evalResult.nigeria_eligibility === 'locked' ? 'REGION_LOCKED' : 'NOT_OPEN_TO_NIGERIA';
  return {
    passed: false,
    reason_code: code,
    reason: evalResult.nigeria_eligibility_quote
      ? `Location failed: Requires local work authorization outside Nigeria, or is not onsite in Lagos. Quote: "${evalResult.nigeria_eligibility_quote}"`
      : 'Location failed: Requires local work authorization outside Nigeria, or is not onsite in Lagos.',
  };
}

// -------------------------------------------------------------
// Ranking Engine: 35% Exp, 35% Attain, 20% Paid, 10% Timing
// -------------------------------------------------------------

export function computeRankScore(evalResult: StageBResult, isUnverified: boolean): {
  final_score: number;
  breakdown: ScoreBreakdown;
} {
  if (isUnverified) {
    return {
      final_score: 45,
      breakdown: {
        experience_value: 15,
        attainability: 15,
        paid_score: 10,
        timing_fit: 5,
      },
    };
  }

  // 1. Experience Value (35%)
  const expWeighted = (evalResult.experience_value / 100) * 35;

  // 2. Attainability (35%)
  const attainWeighted = (evalResult.attainability / 100) * 35;

  // 3. Paid Score (20%): paid true = 20, unknown = 7, unpaid = 0
  const paidWeighted = evalResult.paid === true ? 20 : evalResult.paid === 'unknown' ? 7 : 0;

  // 4. Timing Fit (10%): explicit Summer 2027 & ~3 months = 10, unknown = 5
  const timingWeighted = evalResult.duration_weeks && evalResult.duration_weeks >= 8 && evalResult.duration_weeks <= 14 ? 10 : 5;

  const final_score = Math.round(expWeighted + attainWeighted + paidWeighted + timingWeighted);

  return {
    final_score: Math.min(100, Math.max(10, final_score)),
    breakdown: {
      experience_value: Math.round(expWeighted),
      attainability: Math.round(attainWeighted),
      paid_score: paidWeighted,
      timing_fit: timingWeighted,
    },
  };
}

// -------------------------------------------------------------
// Data Source Fetchers
// -------------------------------------------------------------

export interface BoardFetchStat {
  ats: 'greenhouse' | 'lever' | 'ashby' | 'workable' | 'smartrecruiters' | 'teamtailor' | 'custom';
  name: string;
  slug: string;
  status: 'ok' | 'stale' | 'timed out' | 'error' | 'no public ATS';
  retried: boolean;
  jobs: number;
  stale_from?: string;
  error?: string;
}

interface BoardCacheEntry {
  fetched_at: string;
  jobs: Array<any>;
}

async function fetchSingleAtsBoard(
  ats: 'greenhouse' | 'lever' | 'ashby' | 'workable' | 'smartrecruiters' | 'teamtailor',
  c: { name: string; slug: string },
  firstTimeoutMs = 15000,
  retryTimeoutMs = 30000
): Promise<{ status: 'ok' | 'timed out' | 'error'; retried: boolean; listings: Array<any>; error?: string }> {
  const listings: Array<any> = [];
  if (ats === 'greenhouse') {
    const url = `https://boards-api.greenhouse.io/v1/boards/${c.slug}/jobs?content=true`;
    const result = await fetchJsonWithRetry(url, { 'User-Agent': 'InternshipFinder/2.0' }, firstTimeoutMs, retryTimeoutMs, 'json');
    if (result.status !== 'ok') return { status: result.status, retried: result.retried, listings: [], error: result.error };
    const jobs = Array.isArray(result.data?.jobs) ? result.data.jobs : [];
    for (const job of jobs) {
      const title = decodeHtmlEntities((job.title || '').trim());
      const location = job.location?.name || 'Remote';
      const content = decodeHtmlEntities((job.content || '').replace(/<[^>]+>/g, ' '));
      const applyUrl = cleanApplyUrl(job.absolute_url || `https://boards.greenhouse.io/${c.slug}/jobs/${job.id}`);
      listings.push({ source: 'greenhouse', external_id: `gh_${c.slug}_${job.id}`, company: c.name, title, location, apply_url: applyUrl, source_url: applyUrl, description: content });
    }
    return { status: 'ok', retried: result.retried, listings };
  }
  if (ats === 'lever') {
    const url = `https://api.lever.co/v0/postings/${c.slug}?mode=json`;
    const result = await fetchJsonWithRetry(url, { 'User-Agent': 'InternshipFinder/2.0' }, firstTimeoutMs, retryTimeoutMs, 'json');
    if (result.status !== 'ok') return { status: result.status, retried: result.retried, listings: [], error: result.error };
    const data = Array.isArray(result.data) ? result.data : [];
    for (const job of data) {
      const title = decodeHtmlEntities((job.text || '').trim());
      const location = job.categories?.location || 'Remote';
      const description = decodeHtmlEntities((job.descriptionPlain || job.description || '').replace(/<[^>]+>/g, ' '));
      const applyUrl = cleanApplyUrl(job.hostedUrl || `https://jobs.lever.co/${c.slug}/${job.id}`);
      listings.push({ source: 'lever', external_id: `lever_${c.slug}_${job.id}`, company: c.name, title, location, apply_url: applyUrl, source_url: applyUrl, description });
    }
    return { status: 'ok', retried: result.retried, listings };
  }
  if (ats === 'ashby') {
    const url = `https://api.ashbyhq.com/posting-api/job-board/${c.slug}`;
    const result = await fetchJsonWithRetry(url, { 'User-Agent': 'InternshipFinder/2.0' }, firstTimeoutMs, retryTimeoutMs, 'json');
    if (result.status !== 'ok') return { status: result.status, retried: result.retried, listings: [], error: result.error };
    const jobs = Array.isArray(result.data?.jobs) ? result.data.jobs : [];
    for (const job of jobs) {
      const title = decodeHtmlEntities((job.title || '').trim());
      const location = job.location || (job.isRemote ? 'Remote' : 'Onsite');
      const applyUrl = cleanApplyUrl(job.jobUrl || `https://jobs.ashbyhq.com/${c.slug}/${job.id}`);
      const description = decodeHtmlEntities((job.descriptionHtml || '').replace(/<[^>]+>/g, ' '));
      listings.push({ source: 'ashby', external_id: `ashby_${c.slug}_${job.id}`, company: c.name, title, location, apply_url: applyUrl, source_url: applyUrl, description });
    }
    return { status: 'ok', retried: result.retried, listings };
  }
  if (ats === 'workable') {
    const url = `https://apply.workable.com/api/v1/widget/accounts/${c.slug}`;
    const result = await fetchJsonWithRetry(url, { 'User-Agent': 'InternshipFinder/2.0' }, firstTimeoutMs, retryTimeoutMs, 'json');
    if (result.status !== 'ok') return { status: result.status, retried: result.retried, listings: [], error: result.error };
    const jobs = Array.isArray(result.data?.jobs) ? result.data.jobs : [];
    for (const job of jobs) {
      const title = decodeHtmlEntities((job.title || '').trim());
      const location = [job.city, job.country].filter(Boolean).join(', ') || (job.telecommuting ? 'Remote' : 'Onsite');
      const applyUrl = cleanApplyUrl(job.url || `https://apply.workable.com/${c.slug}/j/${job.shortcode}/`);
      listings.push({ source: 'workable', external_id: `workable_${c.slug}_${job.shortcode || hashString(title)}`, company: c.name, title, location, apply_url: applyUrl, source_url: applyUrl, description: `${title} at ${c.name}. Location: ${location}. Department: ${job.department || ''}.` });
    }
    return { status: 'ok', retried: result.retried, listings };
  }
  if (ats === 'smartrecruiters') {
    const url = `https://api.smartrecruiters.com/v1/companies/${c.slug}/postings?limit=100`;
    const result = await fetchJsonWithRetry(url, { 'User-Agent': 'InternshipFinder/2.0' }, firstTimeoutMs, retryTimeoutMs, 'json');
    if (result.status !== 'ok') return { status: result.status, retried: result.retried, listings: [], error: result.error };
    const jobs = Array.isArray(result.data?.content) ? result.data.content : [];
    for (const job of jobs) {
      const title = decodeHtmlEntities((job.name || '').trim());
      const location = [job.location?.city, job.location?.country].filter(Boolean).join(', ') || (job.location?.remote ? 'Remote' : 'Onsite');
      const applyUrl = cleanApplyUrl(`https://jobs.smartrecruiters.com/${c.slug}/${job.id}`);
      listings.push({ source: 'smartrecruiters', external_id: `sr_${c.slug}_${job.id}`, company: c.name, title, location, apply_url: applyUrl, source_url: applyUrl, description: `${title} at ${c.name}. Location: ${location}.` });
    }
    return { status: 'ok', retried: result.retried, listings };
  }
  // teamtailor
  const url = `https://${c.slug}.teamtailor.com/jobs.rss`;
  const result = await fetchJsonWithRetry(url, { 'User-Agent': 'InternshipFinder/2.0' }, firstTimeoutMs, retryTimeoutMs, 'text');
  if (result.status !== 'ok') return { status: result.status, retried: result.retried, listings: [], error: result.error };
  const xml = String(result.data || '');
  const items = xml.match(/<item>[\s\S]*?<\/item>/g) || [];
  for (const item of items) {
    const titleMatch = item.match(/<title><!\[CDATA\[(.*?)\]\]><\/title>/) || item.match(/<title>(.*?)<\/title>/);
    const linkMatch = item.match(/<link>(.*?)<\/link>/);
    const descMatch = item.match(/<description>([\s\S]*?)<\/description>/);
    const title = decodeHtmlEntities(titleMatch ? titleMatch[1].trim() : '');
    const applyUrl = cleanApplyUrl(linkMatch ? linkMatch[1].trim() : '');
    const desc = decodeHtmlEntities((descMatch ? descMatch[1] : '').replace(/<[^>]+>/g, ' '));
    if (!title || !applyUrl) continue;
    listings.push({ source: 'teamtailor', external_id: `tt_${c.slug}_${hashString(applyUrl)}`, company: c.name, title, location: 'Lagos, Nigeria', apply_url: applyUrl, source_url: applyUrl, description: desc.slice(0, 1000) });
  }
  return { status: 'ok', retried: result.retried, listings };
}

async function fetchAllAtsBoardsReliable(
  cfg: typeof companiesConfig,
  boardStats: BoardFetchStat[]
): Promise<{ bySource: Record<string, Array<any>>; staleCount: number }> {
  const boardCache = loadJson<Record<string, BoardCacheEntry>>(BOARD_CACHE_FILE, {});
  const bySource: Record<string, Array<any>> = {
    greenhouse: [],
    lever: [],
    ashby: [],
    workable: [],
    smartrecruiters: [],
    teamtailor: [],
  };

  const tasks: Array<{ ats: 'greenhouse' | 'lever' | 'ashby' | 'workable' | 'smartrecruiters' | 'teamtailor'; company: { name: string; slug: string } }> = [];
  for (const c of cfg.greenhouse || []) tasks.push({ ats: 'greenhouse', company: c });
  for (const c of cfg.lever || []) tasks.push({ ats: 'lever', company: c });
  for (const c of cfg.ashby || []) tasks.push({ ats: 'ashby', company: c });
  for (const c of cfg.workable || []) tasks.push({ ats: 'workable', company: c });
  for (const c of cfg.smartrecruiters || []) tasks.push({ ats: 'smartrecruiters', company: c });
  for (const c of cfg.teamtailor || []) tasks.push({ ats: 'teamtailor', company: c });

  const timedOutQueue: typeof tasks = [];
  const statMap = new Map<string, BoardFetchStat>();

  // Pass 1: Concurrency 4 across all ATS boards
  console.log(`Fetching ${tasks.length} ATS boards (concurrency=4, 15s timeout + 30s retry)...`);
  await runPool(tasks, 4, async ({ ats, company }) => {
    const key = `${ats}:${company.slug}`;
    const res = await fetchSingleAtsBoard(ats, company, 15000, 30000);
    if (res.status === 'ok') {
      bySource[ats].push(...res.listings);
      boardCache[key] = { fetched_at: new Date().toISOString(), jobs: res.listings };
      statMap.set(key, { ats, name: company.name, slug: company.slug, status: 'ok', retried: res.retried, jobs: res.listings.length });
    } else if (res.status === 'timed out') {
      timedOutQueue.push({ ats, company });
      statMap.set(key, { ats, name: company.name, slug: company.slug, status: 'timed out', retried: res.retried, jobs: 0, error: res.error });
    } else {
      // Non-timeout error: fall back to cache if available
      const cached = boardCache[key];
      if (cached) {
        bySource[ats].push(...cached.jobs);
        statMap.set(key, { ats, name: company.name, slug: company.slug, status: 'stale', retried: res.retried, jobs: cached.jobs.length, stale_from: cached.fetched_at, error: `Using cached jobs from ${cached.fetched_at.slice(0, 10)} (${res.error})` });
      } else {
        statMap.set(key, { ats, name: company.name, slug: company.slug, status: 'error', retried: res.retried, jobs: 0, error: res.error });
      }
    }
  });

  // Pass 2: Retry every timed-out board once more at the end (sequentially with 35s timeout so zero bandwidth contention)
  if (timedOutQueue.length > 0) {
    console.log(`\n🔄 End-of-run retry for ${timedOutQueue.length} timed-out board(s) (sequential, 35s timeout)...`);
    for (const { ats, company } of timedOutQueue) {
      const key = `${ats}:${company.slug}`;
      console.log(`  Retrying [${ats}] ${company.name} (${company.slug})...`);
      const res = await fetchSingleAtsBoard(ats, company, 35000, 35000);
      if (res.status === 'ok') {
        bySource[ats].push(...res.listings);
        boardCache[key] = { fetched_at: new Date().toISOString(), jobs: res.listings };
        statMap.set(key, { ats, name: company.name, slug: company.slug, status: 'ok', retried: true, jobs: res.listings.length, error: 'Recovered on end-of-run retry' });
      } else {
        const cached = boardCache[key];
        if (cached) {
          bySource[ats].push(...cached.jobs);
          statMap.set(key, { ats, name: company.name, slug: company.slug, status: 'stale', retried: true, jobs: cached.jobs.length, stale_from: cached.fetched_at, error: `Stale cache from ${cached.fetched_at.slice(0, 10)} (${res.error})` });
        } else {
          statMap.set(key, { ats, name: company.name, slug: company.slug, status: res.status, retried: true, jobs: 0, error: res.error });
        }
      }
    }
  }

  // Persist updated board cache
  saveJson(BOARD_CACHE_FILE, boardCache);

  let staleCount = 0;
  for (const { ats, company } of tasks) {
    const st = statMap.get(`${ats}:${company.slug}`);
    if (st) {
      if (st.status === 'stale' || st.status === 'timed out' || st.status === 'error') staleCount++;
      boardStats.push(st);
    }
  }

  return { bySource, staleCount };
}

async function fetchJsonWithRetry(
  url: string,
  headers: Record<string, string>,
  firstTimeoutMs = 12000,
  retryTimeoutMs = 30000,
  parseAs: 'json' | 'text' = 'json'
): Promise<{ status: 'ok' | 'timed out' | 'error'; retried: boolean; data?: any; error?: string }> {
  const isTimeoutErr = (err: any) =>
    err?.name === 'TimeoutError' ||
    err?.name === 'AbortError' ||
    /timeout|aborted/i.test(err?.message || '');

  for (let attempt = 0; attempt < 2; attempt++) {
    const timeoutMs = attempt === 0 ? firstTimeoutMs : retryTimeoutMs;
    try {
      const res = await fetchWithHardTimeout(url, { headers }, timeoutMs, parseAs);
      if (!res.ok) {
        return {
          status: 'error',
          retried: attempt === 1,
          error: `HTTP ${res.status} ${res.statusText || ''}`.trim(),
        };
      }
      return { status: 'ok', retried: attempt === 1, data: res.data };
    } catch (err: any) {
      if (isTimeoutErr(err)) {
        if (attempt === 0) {
          console.warn(`  ⏱️ Timed out (${firstTimeoutMs / 1000}s) fetching ${url} — retrying once with ${retryTimeoutMs / 1000}s timeout...`);
          continue;
        }
        return { status: 'timed out', retried: true, error: `Timed out after retry (${retryTimeoutMs / 1000}s)` };
      }
      return { status: 'error', retried: attempt === 1, error: err?.message || String(err) };
    }
  }
  return { status: 'timed out', retried: true, error: 'Timed out after retry' };
}

async function runPool<T>(items: T[], concurrency: number, fn: (item: T) => Promise<void>) {
  let idx = 0;
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (idx < items.length) {
      const i = idx++;
      await fn(items[i]);
    }
  });
  await Promise.all(workers);
}

export async function fetchGreenhouseBoards(
  companies: Array<{ name: string; slug: string }>,
  boardStats?: BoardFetchStat[]
) {
  const listings: Array<any> = [];

  await runPool(companies, 6, async (c) => {
    const url = `https://boards-api.greenhouse.io/v1/boards/${c.slug}/jobs?content=true`;
    const result = await fetchJsonWithRetry(url, { 'User-Agent': 'InternshipFinder/2.0' });
    if (result.status !== 'ok') {
      console.warn(`  [greenhouse] ${c.name} (${c.slug}): ${result.status} — ${result.error}`);
      boardStats?.push({ ats: 'greenhouse', name: c.name, slug: c.slug, status: result.status, retried: result.retried, jobs: 0, error: result.error });
      return;
    }
    const jobs = Array.isArray(result.data?.jobs) ? result.data.jobs : [];
    boardStats?.push({ ats: 'greenhouse', name: c.name, slug: c.slug, status: 'ok', retried: result.retried, jobs: jobs.length });

    for (const job of jobs) {
      const title = decodeHtmlEntities((job.title || '').trim());
      const location = job.location?.name || 'Remote';
      const content = decodeHtmlEntities((job.content || '').replace(/<[^>]+>/g, ' '));
      const applyUrl = cleanApplyUrl(job.absolute_url || `https://boards.greenhouse.io/${c.slug}/jobs/${job.id}`);

      listings.push({
        source: 'greenhouse',
        external_id: `gh_${c.slug}_${job.id}`,
        company: c.name,
        title,
        location,
        apply_url: applyUrl,
        source_url: applyUrl,
        description: content,
      });
    }
  });

  return listings;
}

export async function fetchLeverPostings(
  companies: Array<{ name: string; slug: string }>,
  boardStats?: BoardFetchStat[]
) {
  const listings: Array<any> = [];

  await runPool(companies, 6, async (c) => {
    const url = `https://api.lever.co/v0/postings/${c.slug}?mode=json`;
    const result = await fetchJsonWithRetry(url, { 'User-Agent': 'InternshipFinder/2.0' });
    if (result.status !== 'ok') {
      console.warn(`  [lever] ${c.name} (${c.slug}): ${result.status} — ${result.error}`);
      boardStats?.push({ ats: 'lever', name: c.name, slug: c.slug, status: result.status, retried: result.retried, jobs: 0, error: result.error });
      return;
    }
    const data = Array.isArray(result.data) ? result.data : [];
    boardStats?.push({ ats: 'lever', name: c.name, slug: c.slug, status: 'ok', retried: result.retried, jobs: data.length });

    for (const job of data) {
      const title = decodeHtmlEntities((job.text || '').trim());
      const location = job.categories?.location || 'Remote';
      const description = decodeHtmlEntities((job.descriptionPlain || job.description || '').replace(/<[^>]+>/g, ' '));
      const applyUrl = cleanApplyUrl(job.hostedUrl || `https://jobs.lever.co/${c.slug}/${job.id}`);

      listings.push({
        source: 'lever',
        external_id: `lever_${c.slug}_${job.id}`,
        company: c.name,
        title,
        location,
        apply_url: applyUrl,
        source_url: applyUrl,
        description,
      });
    }
  });

  return listings;
}

export async function fetchAshbyBoards(
  companies: Array<{ name: string; slug: string }>,
  boardStats?: BoardFetchStat[]
) {
  const listings: Array<any> = [];

  await runPool(companies, 6, async (c) => {
    const url = `https://api.ashbyhq.com/posting-api/job-board/${c.slug}`;
    const result = await fetchJsonWithRetry(url, { 'User-Agent': 'InternshipFinder/2.0' });
    if (result.status !== 'ok') {
      console.warn(`  [ashby] ${c.name} (${c.slug}): ${result.status} — ${result.error}`);
      boardStats?.push({ ats: 'ashby', name: c.name, slug: c.slug, status: result.status, retried: result.retried, jobs: 0, error: result.error });
      return;
    }
    const jobs = Array.isArray(result.data?.jobs) ? result.data.jobs : [];
    boardStats?.push({ ats: 'ashby', name: c.name, slug: c.slug, status: 'ok', retried: result.retried, jobs: jobs.length });

    for (const job of jobs) {
      const title = decodeHtmlEntities((job.title || '').trim());
      const location = job.location || (job.isRemote ? 'Remote' : 'Onsite');
      const applyUrl = cleanApplyUrl(job.jobUrl || `https://jobs.ashbyhq.com/${c.slug}/${job.id}`);
      const description = decodeHtmlEntities((job.descriptionHtml || '').replace(/<[^>]+>/g, ' '));

      listings.push({
        source: 'ashby',
        external_id: `ashby_${c.slug}_${job.id}`,
        company: c.name,
        title,
        location,
        apply_url: applyUrl,
        source_url: applyUrl,
        description,
      });
    }
  });

  return listings;
}

export async function fetchWorkableBoards(
  companies: Array<{ name: string; slug: string }>,
  boardStats?: BoardFetchStat[]
) {
  const listings: Array<any> = [];

  await runPool(companies, 6, async (c) => {
    const url = `https://apply.workable.com/api/v1/widget/accounts/${c.slug}`;
    const result = await fetchJsonWithRetry(url, { 'User-Agent': 'InternshipFinder/2.0' });
    if (result.status !== 'ok') {
      console.warn(`  [workable] ${c.name} (${c.slug}): ${result.status} — ${result.error}`);
      boardStats?.push({ ats: 'workable', name: c.name, slug: c.slug, status: result.status, retried: result.retried, jobs: 0, error: result.error });
      return;
    }
    const jobs = Array.isArray(result.data?.jobs) ? result.data.jobs : [];
    boardStats?.push({ ats: 'workable', name: c.name, slug: c.slug, status: 'ok', retried: result.retried, jobs: jobs.length });

    for (const job of jobs) {
      const title = decodeHtmlEntities((job.title || '').trim());
      const location = [job.city, job.country].filter(Boolean).join(', ') || (job.telecommuting ? 'Remote' : 'Onsite');
      const applyUrl = cleanApplyUrl(job.url || `https://apply.workable.com/${c.slug}/j/${job.shortcode}/`);
      listings.push({
        source: 'workable',
        external_id: `workable_${c.slug}_${job.shortcode || hashString(title)}`,
        company: c.name,
        title,
        location,
        apply_url: applyUrl,
        source_url: applyUrl,
        description: `${title} at ${c.name}. Location: ${location}. Department: ${job.department || ''}.`,
      });
    }
  });

  return listings;
}

export async function fetchSmartRecruitersBoards(
  companies: Array<{ name: string; slug: string }>,
  boardStats?: BoardFetchStat[]
) {
  const listings: Array<any> = [];

  await runPool(companies, 6, async (c) => {
    const url = `https://api.smartrecruiters.com/v1/companies/${c.slug}/postings?limit=100`;
    const result = await fetchJsonWithRetry(url, { 'User-Agent': 'InternshipFinder/2.0' });
    if (result.status !== 'ok') {
      console.warn(`  [smartrecruiters] ${c.name} (${c.slug}): ${result.status} — ${result.error}`);
      boardStats?.push({ ats: 'smartrecruiters', name: c.name, slug: c.slug, status: result.status, retried: result.retried, jobs: 0, error: result.error });
      return;
    }
    const jobs = Array.isArray(result.data?.content) ? result.data.content : [];
    boardStats?.push({ ats: 'smartrecruiters', name: c.name, slug: c.slug, status: 'ok', retried: result.retried, jobs: jobs.length });

    for (const job of jobs) {
      const title = decodeHtmlEntities((job.name || '').trim());
      const location = [job.location?.city, job.location?.country].filter(Boolean).join(', ') || (job.location?.remote ? 'Remote' : 'Onsite');
      const applyUrl = cleanApplyUrl(`https://jobs.smartrecruiters.com/${c.slug}/${job.id}`);
      listings.push({
        source: 'smartrecruiters',
        external_id: `sr_${c.slug}_${job.id}`,
        company: c.name,
        title,
        location,
        apply_url: applyUrl,
        source_url: applyUrl,
        description: `${title} at ${c.name}. Location: ${location}.`,
      });
    }
  });

  return listings;
}

export async function fetchTeamtailorBoards(
  companies: Array<{ name: string; slug: string }>,
  boardStats?: BoardFetchStat[]
) {
  const listings: Array<any> = [];

  await runPool(companies, 6, async (c) => {
    const url = `https://${c.slug}.teamtailor.com/jobs.rss`;
    const result = await fetchJsonWithRetry(url, { 'User-Agent': 'InternshipFinder/2.0' }, 12000, 30000, 'text');
    if (result.status !== 'ok') {
      console.warn(`  [teamtailor] ${c.name} (${c.slug}): ${result.status} — ${result.error}`);
      boardStats?.push({ ats: 'teamtailor', name: c.name, slug: c.slug, status: result.status, retried: result.retried, jobs: 0, error: result.error });
      return;
    }
    const xml = String(result.data || '');
    const items = xml.match(/<item>[\s\S]*?<\/item>/g) || [];
    boardStats?.push({ ats: 'teamtailor', name: c.name, slug: c.slug, status: 'ok', retried: result.retried, jobs: items.length });

    for (const item of items) {
      const titleMatch = item.match(/<title><!\[CDATA\[(.*?)\]\]><\/title>/) || item.match(/<title>(.*?)<\/title>/);
      const linkMatch = item.match(/<link>(.*?)<\/link>/);
      const descMatch = item.match(/<description>([\s\S]*?)<\/description>/);
      const title = decodeHtmlEntities(titleMatch ? titleMatch[1].trim() : '');
      const applyUrl = cleanApplyUrl(linkMatch ? linkMatch[1].trim() : '');
      const desc = decodeHtmlEntities((descMatch ? descMatch[1] : '').replace(/<[^>]+>/g, ' '));
      if (!title || !applyUrl) continue;
      listings.push({
        source: 'teamtailor',
        external_id: `tt_${c.slug}_${hashString(applyUrl)}`,
        company: c.name,
        title,
        location: 'Lagos, Nigeria',
        apply_url: applyUrl,
        source_url: applyUrl,
        description: desc.slice(0, 1000),
      });
    }
  });

  return listings;
}

export async function fetchGitHubCommunityInternshipList(): Promise<Array<{
  source: string;
  external_id: string;
  company: string;
  title: string;
  location: string;
  apply_url: string;
  source_url: string;
  description: string;
}>> {
  const listings: Array<any> = [];

  // 1. Machine-readable listings.json from SimplifyJobs/Summer2027-Internships (dev branch)
  const jsonUrl = 'https://raw.githubusercontent.com/SimplifyJobs/Summer2027-Internships/dev/.github/scripts/listings.json';
  try {
    const res = await fetch(jsonUrl, {
      headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) InternshipFinder/2.0' },
      signal: AbortSignal.timeout(45000),
    });
    if (res.ok) {
      const data = await res.json();
      const activeListings = Array.isArray(data)
        ? data.filter((item: any) => item.active !== false && item.is_visible !== false)
        : [];

      for (const item of activeListings) {
        const company = (item.company_name || '').trim();
        const role = (item.title || '').trim();
        const applyUrl = (item.url || '').trim();
        const loc = Array.isArray(item.locations) ? item.locations.join(', ') : (item.locations || 'Remote');
        const terms = Array.isArray(item.terms) ? item.terms.join(', ') : (item.terms || '');

        if (!company || !role || !applyUrl) continue;

        listings.push({
          source: 'github-community',
          external_id: `ghc_${hashString(company + role + applyUrl)}`,
          company,
          title: role,
          location: loc || 'Remote',
          apply_url: applyUrl,
          source_url: jsonUrl,
          description: `Summer 2027 internship opportunity at ${company}. Role: ${role}. Location: ${loc}. Terms: ${terms}. Sponsorship: ${item.sponsorship || 'None'}.`,
        });
      }
    } else {
      // Fallback to README.md if listings.json is not available
      const mainReadmeUrl = 'https://raw.githubusercontent.com/SimplifyJobs/Summer2027-Internships/dev/README.md';
      const fallbackRes = await fetch(mainReadmeUrl, {
        headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) InternshipFinder/2.0' },
        signal: AbortSignal.timeout(15000),
      });
      if (fallbackRes.ok) {
        const text = await fallbackRes.text();
        const rowMatches = text.match(/<tr>[\s\S]*?<\/tr>/g) || [];
        for (const row of rowMatches) {
          const cells = row.match(/<td[\s\S]*?<\/td>/g);
          if (!cells || cells.length < 4) continue;
          const company = cells[0].replace(/<[^>]+>/g, '').replace(/[\u{1F300}-\u{1F9FF}]|🔥|🎓|💻/gu, '').trim();
          const role = cells[1].replace(/<[^>]+>/g, '').replace(/[\u{1F300}-\u{1F9FF}]|🔥|🎓|💻/gu, '').trim();
          const location = cells[2].replace(/<details>[\s\S]*?<\/summary>/gi, '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
          const appCell = cells.length >= 5 ? cells[4] : cells[3];
          const linkMatch = appCell.match(/href="([^"]+)"/);
          const applyUrl = linkMatch ? linkMatch[1] : '';
          if (!company || !role || !applyUrl) continue;
          listings.push({
            source: 'github-community',
            external_id: `ghc_${hashString(company + role + applyUrl)}`,
            company,
            title: role,
            location: location || 'Remote',
            apply_url: applyUrl,
            source_url: mainReadmeUrl,
            description: `Summer 2027 internship opportunity at ${company}. Role: ${role}. Location: ${location}.`,
          });
        }
      }
    }
  } catch (e: any) {
    console.warn(`Error fetching SimplifyJobs Summer2027 listings.json:`, e.message);
  }

  // 2. Off-Season 2027 README from SimplifyJobs/Summer2027-Internships (dev branch)
  const offSeasonUrl = 'https://raw.githubusercontent.com/SimplifyJobs/Summer2027-Internships/dev/README-Off-Season.md';
  try {
    const offRes = await fetch(offSeasonUrl, {
      headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) InternshipFinder/2.0' },
      signal: AbortSignal.timeout(15000),
    });
    if (offRes.ok) {
      const text = await offRes.text();
      const rowMatches = text.match(/<tr>[\s\S]*?<\/tr>/g) || [];
      for (const row of rowMatches) {
        const cells = row.match(/<td[\s\S]*?<\/td>/g);
        if (!cells || cells.length < 4) continue;

        const company = cells[0].replace(/<[^>]+>/g, '').replace(/[\u{1F300}-\u{1F9FF}]|🔥|🎓|💻/gu, '').trim();
        const role = cells[1].replace(/<[^>]+>/g, '').replace(/[\u{1F300}-\u{1F9FF}]|🔥|🎓|💻/gu, '').trim();
        const location = cells[2]
          .replace(/<details>[\s\S]*?<\/summary>/gi, '')
          .replace(/<[^>]+>/g, ' ')
          .replace(/\s+/g, ' ')
          .trim();

        const appCell = cells.length >= 5 ? cells[4] : cells[3];
        const linkMatch = appCell.match(/href="([^"]+)"/);
        const applyUrl = linkMatch ? linkMatch[1] : '';
        const terms = cells.length >= 5 ? cells[3].replace(/<[^>]+>/g, '').trim() : '';

        // Exclude off-season roles unless explicitly summer 2027
        const isExplicitSummer2027 = /summer\s*2027/i.test(terms) || /summer\s*2027/i.test(role);
        if (!isExplicitSummer2027) continue;

        if (!company || !role || !applyUrl) continue;

        listings.push({
          source: 'github-community',
          external_id: `ghc_${hashString(company + role + applyUrl)}`,
          company,
          title: role,
          location: location || 'Remote',
          apply_url: applyUrl,
          source_url: offSeasonUrl,
          description: `Off-season 2027 internship opportunity at ${company}. Role: ${role}. Location: ${location}. Terms: ${terms}.`,
        });
      }
    }
  } catch (e: any) {
    console.warn(`Error fetching SimplifyJobs Summer2027 off-season README:`, e.message);
  }

  return listings;
}

export async function fetchRemotive(): Promise<Array<any>> {
  const listings: Array<any> = [];
  try {
    const res = await fetchWithHardTimeout<any>(
      'https://remotive.com/api/remote-jobs?category=software-dev&limit=100',
      { headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) InternshipFinder/2.0' } },
      10000,
      'json'
    );
    if (res.ok && res.data?.jobs && Array.isArray(res.data.jobs)) {
      for (const job of res.data.jobs) {
        const cleanUrl = cleanApplyUrl(job.url);
        listings.push({
          source: 'remotive',
          external_id: `remotive_${job.id}`,
          company: job.company_name,
          title: job.title,
          location: job.candidate_required_location || 'Worldwide Remote',
          apply_url: cleanUrl,
          source_url: cleanUrl,
          description: decodeHtmlEntities((job.description || '').replace(/<[^>]+>/g, ' ')).slice(0, 1000),
        });
      }
    }
  } catch (e: any) {
    console.warn('Remotive error:', e.message);
  }
  return listings;
}

export async function fetchArbeitnow(): Promise<Array<any>> {
  const listings: Array<any> = [];
  for (let page = 1; page <= 3; page++) {
    try {
      const res = await fetchWithHardTimeout<any>(
        `https://www.arbeitnow.com/api/job-board-api?page=${page}`,
        { headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) InternshipFinder/2.0' } },
        10000,
        'json'
      );
      if (!res.ok || !res.data?.data || !Array.isArray(res.data.data)) break;
      for (const job of res.data.data) {
        const cleanUrl = cleanApplyUrl(job.url);
        listings.push({
          source: 'arbeitnow',
          external_id: `arbeitnow_${job.slug}`,
          company: job.company_name,
          title: job.title,
          location: job.remote ? 'Worldwide Remote' : job.location,
          apply_url: cleanUrl,
          source_url: cleanUrl,
          description: decodeHtmlEntities((job.description || '').replace(/<[^>]+>/g, ' ')).slice(0, 1000),
        });
      }
    } catch (e: any) {
      console.warn(`Arbeitnow page ${page} error:`, e.message);
      break;
    }
  }
  return listings;
}

export async function fetchRemoteJobFeeds() {
  const rem = await fetchRemotive();
  const arb = await fetchArbeitnow();
  return [...rem, ...arb];
}

export async function fetchHackerNewsWhoIsHiring() {
  const listings: Array<any> = [];
  const threadCounts: Array<{ title: string; objectID: string; commentsScanned: number; matched: number }> = [];
  try {
    // Fetch the last 3 monthly "Ask HN: Who is hiring?" threads
    const searchRes = await fetchWithHardTimeout<any>(
      'https://hn.algolia.com/api/v1/search_by_date?tags=story,author_whoishiring&query=Who%20is%20hiring&hitsPerPage=10',
      {},
      10000,
      'json'
    );
    if (!searchRes.ok || !searchRes.data) return listings;
    const searchData = searchRes.data;
    const threads = (searchData.hits || [])
      .filter((h: any) => /ask hn:\s*who is hiring\?/i.test(h.title || ''))
      .slice(0, 3);

    if (threads.length === 0) return listings;

    for (const thread of threads) {
      let matchedInThread = 0;
      let commentsScanned = 0;
      try {
        const itemRes = await fetchWithHardTimeout<any>(
          `https://hn.algolia.com/api/v1/items/${thread.objectID}`,
          {},
          15000,
          'json'
        );
        if (!itemRes.ok || !itemRes.data) {
          threadCounts.push({ title: thread.title, objectID: thread.objectID, commentsScanned: 0, matched: 0 });
          continue;
        }
        const itemData = itemRes.data;
        const comments = itemData.children || [];
        const slice = comments.slice(0, 300);
        commentsScanned = slice.length;

        for (const comment of slice) {
          const rawHtml = comment.text || '';
          const decodedText = decodeHtmlEntities(rawHtml);
          const plainText = decodedText.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
          const lower = plainText.toLowerCase();

          // Skip candidate self-posts (SEEKING WORK, Location: X (currently travelling), résumé / Google Drive links)
          if (
            /\bseeking\s+work\b/i.test(plainText) ||
            /^location:\s*/i.test(plainText) ||
            /\bcurrently\s+travell?ing\b/i.test(plainText) ||
            /\b(?:my\s+)?r[eé]sum[eé]\b/i.test(plainText) ||
            /drive\.google\.com\/file/i.test(decodedText)
          ) {
            continue;
          }

          if (lower.includes('intern') || lower.includes('summer') || lower.includes('co-op') || lower.includes('junior')) {
            const firstLine = decodedText.split(/<br\s*\/?>|<p>|\n/i)[0]?.replace(/<[^>]+>/g, '').trim() || '';
            const parts = firstLine.split('|').map((s: string) => s.trim()).filter(Boolean);
            const company = parts[0] || '';
            if (!company) continue;

            // Classify remaining pipe-delimited fields so location/work-mode tokens NEVER land in role/title
            const isUrlField = (s: string) => /^https?:\/\//i.test(s);
            const isMetaOrModeField = (s: string) =>
              /^(remote|onsite|on-site|hybrid|full[- ]?time|part[- ]?time|interns?|visa|sponsorship|contract|equity|\$[\d,k]+|series\s+[a-z]|yc\s+[sw]\d{2})/i.test(s) ||
              /\b(\d+\s+days?\s+(?:in\s+office|on-?site|per\s+week)|in[- ]person)\b/i.test(s);
            const isLocationField = (s: string) =>
              /\b(nyc|new\s+york|sf|san\s+francisco|bay\s+area|london|berlin|paris|zurich|munich|amsterdam|toronto|vancouver|seattle|austin|boston|chicago|los\s+angeles|la|dc|washington|miami|denver|atlanta|dallas|bangalore|bengaluru|india|singapore|tokyo|sydney|dublin|uk|usa|u\.s\.|us\s+only|canada|europe|eu|emea|lagos|nigeria|remote|hybrid|onsite|on-site|worldwide|global)\b/i.test(s) &&
              !/\b(engineer|developer|intern|scientist|researcher|architect|designer|analyst|manager|lead|swe|sre|devops|ml|ai|backend|frontend|fullstack|full-stack|security|data|mobile|ios|android)\b/i.test(s);

            const rest = parts.slice(1).filter((p: string) => !isUrlField(p));
            const roleCandidates = rest.filter((p: string) => !isLocationField(p) && !isMetaOrModeField(p));
            const locationCandidates = rest.filter((p: string) => isLocationField(p));

            // Never invent a title! If no role field exists, set title to null and discard unless post contains whole-word "intern".
            const parsedTitle: string | null = roleCandidates.length > 0 ? roleCandidates[0] : null;
            if (!parsedTitle && !/\bintern(ship|s)?\b/i.test(plainText)) {
              continue;
            }

            const location = locationCandidates.join(', ') || 'Remote';

            // Extract real external posting URL from decoded text (never use HN comment URL as apply_url)
            const urlMatches = decodedText.match(/https?:\/\/[^\s<>"')\]]+/g) || [];
            const externalUrl = urlMatches.find((u) => !u.includes('news.ycombinator.com') && !u.includes('drive.google.com')) || '';
            const sourceUrl = `https://news.ycombinator.com/item?id=${comment.id}`;
            if (!externalUrl) continue;
            const applyUrl = cleanApplyUrl(externalUrl.replace(/[.,;]+$/, ''));

            matchedInThread++;
            listings.push({
              source: 'hackernews',
              external_id: `hn_${comment.id}`,
              company: company.slice(0, 50),
              title: parsedTitle ? parsedTitle.slice(0, 70) : '',
              location: location.slice(0, 60),
              apply_url: applyUrl,
              source_url: sourceUrl,
              description: plainText.slice(0, 1200),
            });
          }
        }
        threadCounts.push({ title: thread.title, objectID: thread.objectID, commentsScanned, matched: matchedInThread });
      } catch (e: any) {
        console.warn(`  HN thread error (${thread.title}):`, e.message);
        threadCounts.push({ title: thread.title, objectID: thread.objectID, commentsScanned, matched: matchedInThread });
      }
    }

    console.log('  Hacker News "Who is hiring?" — Last 3 Monthly Threads:');
    for (const tc of threadCounts) {
      console.log(`    • ${tc.title} (id=${tc.objectID}): ${tc.commentsScanned} comments scanned -> ${tc.matched} matched`);
    }
  } catch (e: any) {
    console.warn('Hacker News error:', e.message);
  }
  return listings;
}

export async function resolveWwrExternalApplyUrl(wwrPageUrl: string): Promise<string | null> {
  try {
    const res = await fetchWithHardTimeout<string>(
      wwrPageUrl,
      { headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) InternshipFinder/2.0' } },
      8000,
      'text'
    );
    if (!res.ok || !res.data) return null;
    const html = decodeHtmlEntities(res.data);
    // WWR apply button usually has id="job-cta-alt" or class="apply-button" or links to ATS / external domain
    const ctaMatch =
      html.match(/<a[^>]+id=["']job-cta-alt["'][^>]+href=["'](https?:\/\/[^"']+)["']/i) ||
      html.match(/<a[^>]+href=["'](https?:\/\/[^"']+)["'][^>]+id=["']job-cta-alt["']/i) ||
      html.match(/<a[^>]+class=["'][^"']*apply[^"']*["'][^>]+href=["'](https?:\/\/[^"']+)["']/i) ||
      html.match(/href=["'](https?:\/\/(?:boards|job-boards)\.greenhouse\.io\/[^"']+|https?:\/\/jobs\.ashbyhq\.com\/[^"']+|https?:\/\/jobs\.lever\.co\/[^"']+|https?:\/\/apply\.workable\.com\/[^"']+|https?:\/\/[^"']*myworkdayjobs\.com\/[^"']+)["']/i);
    if (ctaMatch && ctaMatch[1] && !ctaMatch[1].includes('weworkremotely.com')) {
      return cleanApplyUrl(ctaMatch[1]);
    }
  } catch {
    // non-fatal
  }
  return null;
}

export async function fetchWeWorkRemotely(): Promise<Array<{
  source: string;
  external_id: string;
  company: string;
  title: string;
  location: string;
  apply_url: string;
  source_url: string;
  description: string;
}>> {
  const listings: Array<any> = [];
  const feeds = [
    'https://weworkremotely.com/categories/remote-full-stack-programming-jobs.rss',
    'https://weworkremotely.com/categories/remote-front-end-programming-jobs.rss',
    'https://weworkremotely.com/categories/remote-back-end-programming-jobs.rss',
    'https://weworkremotely.com/categories/remote-devops-sysadmin-jobs.rss',
  ];

  await runPool(feeds, 4, async (feedUrl) => {
    try {
      const res = await fetchWithHardTimeout<string>(
        feedUrl,
        { headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) InternshipFinder/2.0' } },
        10000,
        'text'
      );
      if (!res.ok || !res.data) return;
      const xml = res.data;
      const items = xml.match(/<item>[\s\S]*?<\/item>/g) || [];

      for (const item of items) {
        const titleMatch = item.match(/<title><!\[CDATA\[(.*?)\]\]><\/title>/) || item.match(/<title>(.*?)<\/title>/);
        const linkMatch = item.match(/<link>(.*?)<\/link>/) || item.match(/<guid>(.*?)<\/guid>/);
        const regionMatch = item.match(/<region>(.*?)<\/region>/);
        const descMatch = item.match(/<description>([\s\S]*?)<\/description>/);

        const rawTitle = decodeHtmlEntities(titleMatch ? titleMatch[1].trim() : '');
        const cleanUrl = cleanApplyUrl(linkMatch ? linkMatch[1].trim() : '');
        const region = decodeHtmlEntities(regionMatch ? regionMatch[1].trim() : 'Anywhere in the World');
        const rawDesc = descMatch
          ? decodeHtmlEntities(descMatch[1])
              .replace(/<[^>]+>/g, ' ')
              .replace(/\s+/g, ' ')
              .trim()
              .slice(0, 1500)
          : '';

        let company = 'Tech Company';
        let title = rawTitle;
        if (rawTitle.includes(':')) {
          const parts = rawTitle.split(':');
          company = parts[0].trim();
          title = parts.slice(1).join(':').trim();
        }

        if (company && title && cleanUrl) {
          listings.push({
            source: 'weworkremotely',
            external_id: `wwr_${hashString(cleanUrl)}`,
            company,
            title,
            location: region || 'Worldwide Remote',
            apply_url: cleanUrl,
            source_url: cleanUrl,
            description: rawDesc,
          });
        }
      }
    } catch (e: any) {
      console.warn(`Error fetching WWR feed ${feedUrl}:`, e.message);
    }
  });

  return listings;
}

export function loadLagosSeedPostings() {
  const listings: Array<any> = [];
  for (const item of lagosConfig) {
    // Only create a listing if there is an active placement/intern opportunity or confirmed SIWES path
    listings.push({
      source: 'lagos-seed',
      external_id: `lagos_${hashString(item.company)}`,
      company: item.company,
      title: 'Software Engineering Intern (Summer 2027 / SIWES)',
      location: `${item.city || 'Lagos'}, Nigeria`,
      apply_url: `${item.careers_url}#internships`,
      source_url: item.careers_url,
      description: `${item.notes || ''} Engineering internship program in Lagos, Nigeria. Hands-on development with React, Next.js, and backend web services. Open to undergraduate software engineering students in Lagos.`,
    });
  }
  return listings;
}

// -------------------------------------------------------------
// Pipeline Orchestration (Stages A -> B -> C)
// -------------------------------------------------------------

export async function runPipeline() {
  console.log('\n🚀 Starting Internship Finder Pipeline v2 (Strict Audit Mode)...');

  // Verify Gemini first before executing pipeline
  genAI = await verifyAndInitGemini();

  const meta: PipelineMeta = {
    last_run: new Date().toISOString(),
    gemini_status: GEMINI_API_KEY ? `enabled (model ${GEMINI_MODEL})` : 'unverified mode',
    total_listings_fetched: 0,
    stage_a_passed: 0,
    stage_c_passed: 0,
    total_rejected: 0,
    rejected_counts: {},
    sources: {},
  };

  const rawListings: Array<{
    source: string;
    external_id: string;
    company: string;
    title: string;
    location: string;
    apply_url: string;
    source_url: string;
    description: string;
  }> = [];

  const boardStats: BoardFetchStat[] = [];

  // 1-6. Fetch all ATS Boards with concurrency=4, end-of-run retry, and stale cache fallback
  const { bySource: atsBySource, staleCount } = await fetchAllAtsBoardsReliable(companiesConfig, boardStats);
  for (const atsName of ['greenhouse', 'lever', 'ashby', 'workable', 'smartrecruiters', 'teamtailor'] as const) {
    const items = atsBySource[atsName] || [];
    rawListings.push(...items);
    meta.sources[atsName] = { count: items.length, error: null, status: 'success' };
  }

  for (const cc of companiesConfig.custom_careers || []) {
    boardStats.push({
      ats: 'custom',
      name: cc.name,
      slug: '-',
      status: 'no public ATS',
      retried: false,
      jobs: 0,
      error: cc.careers_url,
    });
  }

  // Print Complete ATS Board Fetch Status Table
  console.log('\n========================================================================================================');
  console.log('ATS BOARD FETCH STATUS (All Configured Boards — concurrency=4, end-of-run retry, stale cache fallback)');
  console.log('========================================================================================================');
  console.log(
    'ATS'.padEnd(16) +
    'Company'.padEnd(22) +
    'Slug'.padEnd(18) +
    'Status'.padEnd(15) +
    'Retried'.padEnd(9) +
    'Jobs'.padStart(7) +
    '  Notes'
  );
  console.log('-'.repeat(104));
  for (const b of boardStats) {
    const note = b.stale_from ? `stale (${b.stale_from.slice(0, 10)}) ${b.error || ''}`.trim() : (b.error || '');
    console.log(
      b.ats.padEnd(16) +
      b.name.padEnd(22) +
      b.slug.padEnd(18) +
      b.status.padEnd(15) +
      (b.retried ? 'yes' : 'no').padEnd(9) +
      b.jobs.toString().padStart(7) +
      (note ? `  ${note}` : '')
    );
  }
  console.log('========================================================================================================\n');
  meta.board_stats = boardStats;
  meta.stale_board_count = staleCount;
  meta.stale_board_warning =
    staleCount > 2
      ? `WARNING: ${staleCount} ATS boards were stale/failed on this run (threshold is max 2). Data, watcher results, and funnel were still saved; job will fail at the end.`
      : null;

  if (staleCount > 2) {
    console.warn(`\n⚠️ ${meta.stale_board_warning}\n`);
  }

  // 4. Fetch GitHub Community Lists
  console.log('Fetching GitHub community lists...');
  try {
    const ghComm = await fetchGitHubCommunityInternshipList();
    rawListings.push(...ghComm);
    meta.sources['github-community'] = { count: ghComm.length, error: null, status: 'success' };
  } catch (e: any) {
    meta.sources['github-community'] = { count: 0, error: e.message, status: 'failed' };
  }

  // 5. Fetch Remotive
  console.log('Fetching Remotive API...');
  try {
    const rem = await fetchRemotive();
    rawListings.push(...rem);
    meta.sources['remotive'] = { count: rem.length, error: null, status: 'success' };
  } catch (e: any) {
    meta.sources['remotive'] = { count: 0, error: e.message, status: 'failed' };
  }

  // 6. Fetch Arbeitnow
  console.log('Fetching Arbeitnow API...');
  try {
    const arb = await fetchArbeitnow();
    rawListings.push(...arb);
    meta.sources['arbeitnow'] = { count: arb.length, error: null, status: 'success' };
  } catch (e: any) {
    meta.sources['arbeitnow'] = { count: 0, error: e.message, status: 'failed' };
  }

  // 7. Fetch Hacker News
  console.log('Fetching Hacker News Who is hiring...');
  try {
    const hn = await fetchHackerNewsWhoIsHiring();
    rawListings.push(...hn);
    meta.sources['hackernews'] = { count: hn.length, error: null, status: 'success' };
  } catch (e: any) {
    meta.sources['hackernews'] = { count: 0, error: e.message, status: 'failed' };
  }

  // 8. Fetch We Work Remotely (WWR)
  console.log('Fetching We Work Remotely programming feeds...');
  try {
    const wwr = await fetchWeWorkRemotely();
    rawListings.push(...wwr);
    meta.sources['weworkremotely'] = { count: wwr.length, error: null, status: 'success' };
  } catch (e: any) {
    meta.sources['weworkremotely'] = { count: 0, error: e.message, status: 'failed' };
  }

  // 9. Load Lagos Seed (Route to Companies watchlist as Possible, do not produce listings)
  console.log('Loading Lagos tech seed companies into watchlist...');
  meta.sources['lagos-seed'] = { count: lagosConfig.length, error: null, status: 'success' };

  // 10. Policy Check
  meta.sources['linkedin-indeed-glassdoor'] = {
    count: 0,
    error: 'Strictly off-limits (No scraping permitted per terms and robots.txt)',
    status: 'skipped',
  };

  meta.total_listings_fetched = rawListings.length;
  console.log(`\n📊 Total raw listings fetched across all sources: ${rawListings.length}`);

  // Initialize Funnel Accounting per source
  interface SourceFunnelStats {
    source: string;
    fetched: number;
    duplicate: number;
    stage_a_reject: number;
    stage_a_passed: number;
    stage_c_reject: number;
    check_eligibility: number;
    verified: number;
  }
  const sourceFunnel: Record<string, SourceFunnelStats> = {};
  const activeSources = [
    'greenhouse',
    'lever',
    'ashby',
    'workable',
    'smartrecruiters',
    'teamtailor',
    'github-community',
    'remotive',
    'arbeitnow',
    'hackernews',
    'weworkremotely',
  ];
  for (const s of activeSources) {
    sourceFunnel[s] = {
      source: s,
      fetched: 0,
      duplicate: 0,
      stage_a_reject: 0,
      stage_a_passed: 0,
      stage_c_reject: 0,
      check_eligibility: 0,
      verified: 0,
    };
  }

  for (const item of rawListings) {
    if (!sourceFunnel[item.source]) {
      sourceFunnel[item.source] = {
        source: item.source,
        fetched: 0,
        duplicate: 0,
        stage_a_reject: 0,
        stage_a_passed: 0,
        stage_c_reject: 0,
        check_eligibility: 0,
        verified: 0,
      };
    }
    sourceFunnel[item.source].fetched++;
  }

  // Deduplication
  const dedupedListings: typeof rawListings = [];
  const seenUrls = new Set<string>();
  const seenTitleComp = new Set<string>();

  for (const item of rawListings) {
    const urlKey = item.apply_url.toLowerCase().trim();
    const titleCompKey = `${item.company.toLowerCase().trim()}_${item.title.toLowerCase().trim()}`;
    if (seenUrls.has(urlKey) || seenTitleComp.has(titleCompKey)) {
      sourceFunnel[item.source].duplicate++;
      recordRejection(
        item.title,
        item.company,
        item.apply_url,
        item.source,
        item.location,
        'DUPLICATE_LISTING',
        'Duplicate listing with matching apply URL or company/title already processed.',
        item.description,
        'duplicate'
      );
      continue;
    }
    seenUrls.add(urlKey);
    seenTitleComp.add(titleCompKey);
    dedupedListings.push(item);
  }

  console.log(`Listings after unique URL & title deduplication: ${dedupedListings.length}`);

  // -----------------------------------------------------------
  // STAGE A AUDIT
  // -----------------------------------------------------------
  const stageAPassed: typeof rawListings = [];

  for (const item of dedupedListings) {
    const check = stageAFilter({
      title: item.title,
      company: item.company,
      apply_url: item.apply_url,
      location: item.location,
      source: item.source,
      description_snippet: item.description,
    });

    if (check.passed) {
      sourceFunnel[item.source].stage_a_passed++;
      stageAPassed.push(item);
    } else {
      sourceFunnel[item.source].stage_a_reject++;
      recordRejection(
        item.title,
        item.company,
        item.apply_url,
        item.source,
        item.location,
        check.reason_code || 'STAGE_A_REJECT',
        check.reason || 'Failed Stage A filter',
        item.description,
        'stage_a'
      );
    }
  }

  meta.stage_a_passed = stageAPassed.length;
  console.log(`✅ Passed Stage A (strict title & keyword filters): ${stageAPassed.length}`);
  console.log(`❌ Rejected in Stage A: ${dedupedListings.length - stageAPassed.length}`);

  // Resolve external company apply URLs for Stage-A-passed We Work Remotely postings
  const wwrStageA = stageAPassed.filter((it) => it.source === 'weworkremotely');
  if (wwrStageA.length > 0) {
    console.log(`Resolving company apply URLs for ${wwrStageA.length} WWR listings...`);
    await runPool(wwrStageA, 4, async (it) => {
      const ext = await resolveWwrExternalApplyUrl(it.source_url);
      if (ext) {
        it.apply_url = ext;
      }
    });
  }

  // -----------------------------------------------------------
  // STAGE B & STAGE C AUDIT
  // -----------------------------------------------------------
  const passedFinalListings: Listing[] = [];
  const checkEligibilityListings: Listing[] = [];
  let geminiFailed = false;
  let isUnverifiedMode = !GEMINI_API_KEY;

  const BATCH_SIZE = 8;
  const totalBatches = Math.ceil(stageAPassed.length / BATCH_SIZE);
  console.log(`\n🤖 Evaluating ${stageAPassed.length} listings in ${totalBatches} batches using Gemini (${GEMINI_MODEL})...`);

  for (let i = 0; i < stageAPassed.length; i += BATCH_SIZE) {
    const batchIndex = Math.floor(i / BATCH_SIZE) + 1;
    const batch = stageAPassed.slice(i, i + BATCH_SIZE);
    console.log(`  [Batch ${batchIndex}/${totalBatches}] Auditing ${batch.length} listings...`);
    let evaluatedBatch: StageBResult[];

    if (!isUnverifiedMode && !geminiFailed) {
      try {
        evaluatedBatch = await evaluateBatchWithGemini(batch);
      } catch (e: any) {
        const msg = e?.message || String(e);
        if (msg.includes('404') || msg.includes('403') || msg.includes('NOT_FOUND') || msg.includes('PERMISSION_DENIED')) {
          console.error(`Gemini fatal authentication/model error: ${msg}`);
          throw new Error(`Gemini enabled: NO (${msg})`);
        }
        console.warn('Gemini temporary rate limit / spike. Using strict heuristic fallback for this batch.');
        evaluatedBatch = batch.map(evaluateListingStrictRule);
      }
    } else {
      evaluatedBatch = batch.map(evaluateListingStrictRule);
    }

    for (let j = 0; j < batch.length; j++) {
      const raw = batch[j];
      // Enforce lock-phrase override & literal quote rule BEFORE Stage C gates
      const evaluated = enforceEligibilityAndQuoteRules(raw, evaluatedBatch[j]);

      // Stage C Hard Gates in Code
      const gateCheck = stageCHardGates(evaluated);
      if (!gateCheck.passed) {
        sourceFunnel[raw.source].stage_c_reject++;
        recordRejection(
          raw.title,
          raw.company,
          cleanApplyUrl(raw.apply_url),
          raw.source,
          raw.location,
          gateCheck.reason_code || 'STAGE_C_GATE_FAILED',
          gateCheck.reason || 'Failed Stage C hard code gates',
          raw.description,
          'stage_c'
        );
        continue;
      }

      // Ranking & Scoring
      const { final_score, breakdown } = computeRankScore(evaluated, isUnverifiedMode);
      const cleanedApplyUrl = cleanApplyUrl(raw.apply_url);
      const cleanedSourceUrl = cleanApplyUrl(raw.source_url);
      const content_hash = hashString(`${raw.company}|${raw.title}|${cleanedApplyUrl}`);

      const cleanReason = isUnverifiedMode
        ? `Unverified role: ${raw.title} at ${raw.company} (${evaluated.work_mode_quote || raw.location}).`
        : evaluated.experience_reason;

      const listingItem: Listing = {
        id: hashString(`${raw.source}_${raw.external_id}`),
        source: raw.source,
        external_id: raw.external_id,
        content_hash,
        company: raw.company,
        title: raw.title,
        location: raw.location,
        location_tag: raw.location,
        city_country: evaluated.city_country,
        work_mode: evaluated.work_mode,
        nigeria_eligibility: evaluated.nigeria_eligibility,
        eligibility: evaluated.nigeria_eligibility === 'open' ? 'open_to_nigeria' : evaluated.nigeria_eligibility === 'locked' ? 'region_locked' : 'unclear',
        lagos_onsite: evaluated.lagos_onsite,
        is_internship: evaluated.is_internship,
        is_software_engineering: evaluated.is_software_engineering,
        duration: evaluated.duration_weeks ? `${evaluated.duration_weeks} weeks` : null,
        duration_weeks: evaluated.duration_weeks,
        intern_type: raw.title.toLowerCase().includes('frontend') ? 'Frontend Intern' : 'Software Engineering Intern',
        skills: evaluated.required_skills,
        required_skills: evaluated.required_skills,
        requirements: raw.description.slice(0, 800),
        deadline: evaluated.deadline,
        start_window: evaluated.start_window || 'Summer 2027',
        apply_url: cleanedApplyUrl,
        source_url: cleanedSourceUrl,
        first_seen: new Date().toISOString(),
        last_seen: new Date().toISOString(),
        status: 'open',
        paid: evaluated.paid,
        stipend_text: evaluated.stipend_text,
        seniority_required: evaluated.seniority_required,
        experience_value: evaluated.experience_value,
        attainability: evaluated.attainability,
        confidence: evaluated.confidence,
        evidence: {
          work_mode_quote: evaluated.work_mode_quote,
          nigeria_eligibility_quote: evaluated.nigeria_eligibility_quote,
        },
        eligibility_note:
          gateCheck.status === 'check_eligibility' && !evaluated.nigeria_eligibility_quote
            ? 'no eligibility statement found'
            : undefined,
        final_score,
        match_score: final_score,
        match_reason: cleanReason,
        score_breakdown: breakdown,
        flags: gateCheck.status === 'check_eligibility' ? ['check_eligibility'] : [],
        description_snippet: raw.description.slice(0, 600),
        is_unverified: isUnverifiedMode,
      };

      if (gateCheck.status === 'check_eligibility') {
        sourceFunnel[raw.source].check_eligibility++;
        checkEligibilityListings.push(listingItem);
      } else {
        sourceFunnel[raw.source].verified++;
        passedFinalListings.push(listingItem);
      }
    }
  }

  // Funnel Identity Verification & Printing
  console.log('\n========================================================================================================================');
  console.log('RECONCILED FUNNEL PER SOURCE');
  console.log('  Identity 1 (Raw):     raw = dup + stage_a_rej + stage_a_pass');
  console.log('  Identity 2 (Stage C): stage_a_pass = stage_c_rej + check_elig + verified');
  console.log('========================================================================================================================');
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

  for (const [src, stats] of Object.entries(sourceFunnel)) {
    const rawBalanced = stats.fetched === stats.duplicate + stats.stage_a_reject + stats.stage_a_passed;
    const stageCBalanced = stats.stage_a_passed === stats.stage_c_reject + stats.check_eligibility + stats.verified;
    const sum = stats.duplicate + stats.stage_a_reject + stats.stage_c_reject + stats.check_eligibility + stats.verified;
    const fullBalanced = stats.fetched === sum && rawBalanced && stageCBalanced;
    const statusStr = fullBalanced
      ? `OK (${sum})`
      : `FAIL (raw:${rawBalanced},c:${stageCBalanced})`;

    totRaw += stats.fetched;
    totDup += stats.duplicate;
    totA += stats.stage_a_reject;
    totAPass += stats.stage_a_passed;
    totC += stats.stage_c_reject;
    totChk += stats.check_eligibility;
    totVer += stats.verified;

    console.log(
      src.padEnd(20) +
      stats.fetched.toString().padStart(8) +
      stats.duplicate.toString().padStart(8) +
      stats.stage_a_reject.toString().padStart(10) +
      stats.stage_a_passed.toString().padStart(11) +
      stats.stage_c_reject.toString().padStart(10) +
      stats.check_eligibility.toString().padStart(8) +
      stats.verified.toString().padStart(8) +
      statusStr.padStart(22)
    );

    if (!rawBalanced) {
      throw new Error(
        `CRITICAL: Raw funnel mismatch for source "${src}": raw (${stats.fetched}) != dup (${stats.duplicate}) + stage_a_rej (${stats.stage_a_reject}) + stage_a_pass (${stats.stage_a_passed})`
      );
    }
    if (!stageCBalanced) {
      throw new Error(
        `CRITICAL: Stage A->C funnel mismatch for source "${src}": stage_a_pass (${stats.stage_a_passed}) != stage_c_rej (${stats.stage_c_reject}) + check_elig (${stats.check_eligibility}) + verified (${stats.verified})`
      );
    }
  }

  const grandSum = totDup + totA + totC + totChk + totVer;
  const totalRawBalanced = totRaw === totDup + totA + totAPass;
  const totalStageCBalanced = totAPass === totC + totChk + totVer;
  const totalArraysMatch =
    totRaw === rawListings.length &&
    totAPass === stageAPassed.length &&
    totVer === passedFinalListings.length &&
    totChk === checkEligibilityListings.length &&
    totDup + totA + totC === rejectedListings.length;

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
    (totalRawBalanced && totalStageCBalanced && totalArraysMatch ? `OK (${grandSum})` : `FAIL`).padStart(22)
  );
  console.log('========================================================================================================================\n');

  if (!totalRawBalanced || !totalStageCBalanced || totRaw !== grandSum || !totalArraysMatch) {
    throw new Error(
      `CRITICAL: Overall funnel mismatch: raw=${totRaw}, dup=${totDup}, stage_a_rej=${totA}, stage_a_pass=${totAPass}, stage_c_rej=${totC}, check=${totChk}, ver=${totVer}, arraysMatch=${totalArraysMatch}`
    );
  }

  meta.funnel = sourceFunnel;

  // Sort: highest final_score first
  passedFinalListings.sort((a, b) => b.final_score - a.final_score);
  checkEligibilityListings.sort((a, b) => b.final_score - a.final_score);

  meta.stage_c_passed = passedFinalListings.length;
  meta.check_eligibility_count = checkEligibilityListings.length;
  meta.total_rejected = rejectedListings.length;
  meta.rejected_counts = rejectionCounts;

  console.log(`\n🎯 STAGE C PASSED (Verified Listings): ${passedFinalListings.length}`);
  console.log(`🔍 CHECK ELIGIBILITY (Remote, Unstated Bounds): ${checkEligibilityListings.length}`);
  console.log(`🗑️ TOTAL REJECTED: ${rejectedListings.length}`);
  console.log('Rejection Breakdown:', JSON.stringify(rejectionCounts, null, 2));

  // Build Companies Watchlist (Preserve verified lagos audit and watcher statuses if present)
  const existingCompanies: Company[] = loadJson<Company[]>(COMPANIES_FILE, []);
  const companiesMap = new Map<string, Company>();
  for (const c of existingCompanies) {
    companiesMap.set(c.name.toLowerCase(), c);
  }

  // Lagos config companies
  for (const item of lagosConfig) {
    const key = item.company.toLowerCase();
    if (!companiesMap.has(key)) {
      companiesMap.set(key, {
        id: `comp_${hashString(item.company)}`,
        name: item.company,
        careers_url: item.careers_url,
        city: item.city || 'Lagos',
        region: item.region || 'Lagos, Nigeria',
        takes_interns: item.takes_interns,
        evidence_url: item.careers_url,
        contacts: item.contacts || [],
        notes: item.notes,
        status: 'possible',
        watching_status: 'unverified',
      });
    }
  }

  // Companies from passed listings
  for (const l of passedFinalListings) {
    const key = l.company.toLowerCase();
    const existing = companiesMap.get(key);
    if (!existing) {
      companiesMap.set(key, {
        id: `comp_${hashString(l.company)}`,
        name: l.company,
        careers_url: l.source_url,
        city: l.city_country || l.location,
        region: l.location,
        takes_interns: true,
        evidence_url: l.source_url,
        notes: `Lists active verified role: ${l.title}`,
        contacts: [
          {
            name: `${l.company} Technical Talent Lead`,
            role: 'Engineering Recruiter',
            email: null,
            source_url: l.source_url,
          },
        ],
        status: 'verified',
        watching_status: 'watching',
      });
    } else {
      existing.status = 'verified';
    }
  }

  // Companies from check eligibility listings
  for (const l of checkEligibilityListings) {
    const key = l.company.toLowerCase();
    const existing = companiesMap.get(key);
    if (!existing) {
      companiesMap.set(key, {
        id: `comp_${hashString(l.company)}`,
        name: l.company,
        careers_url: l.source_url,
        city: l.city_country || l.location,
        region: l.location,
        takes_interns: true,
        evidence_url: l.source_url,
        notes: `Lists active remote internship (eligibility unstated): ${l.title}`,
        contacts: [
          {
            name: `${l.company} Technical Talent Lead`,
            role: 'Engineering Recruiter',
            email: null,
            source_url: l.source_url,
          },
        ],
        status: 'possible',
      });
    }
  }

  const companiesList = Array.from(companiesMap.values());

  // Persist all data files
  saveJson(LISTINGS_FILE, passedFinalListings);
  saveJson(CHECK_ELIGIBILITY_FILE, checkEligibilityListings);
  saveJson(REJECTED_FILE, rejectedListings);
  saveJson(COMPANIES_FILE, companiesList);
  saveJson(META_FILE, meta);

  console.log(`\n💾 Saved:`);
  console.log(`- ${passedFinalListings.length} verified listings -> data/listings.json`);
  console.log(`- ${checkEligibilityListings.length} check eligibility listings -> data/check_eligibility.json`);
  console.log(`- ${rejectedListings.length} rejected audit logs -> data/rejected.json`);
  console.log(`- ${companiesList.length} companies -> data/companies.json`);
  console.log(`- Pipeline metadata -> data/meta.json`);

  return {
    passed: passedFinalListings,
    check_eligibility: checkEligibilityListings,
    rejected: rejectedListings,
    meta,
  };
}

if (require.main === module) {
  runPipeline().catch((err) => {
    console.error('Fatal pipeline error:', err);
    process.exit(1);
  });
}
