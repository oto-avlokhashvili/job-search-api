import { ConflictException, Injectable, NotFoundException, UnauthorizedException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { IsNull, Repository } from 'typeorm';
import { createHash } from 'crypto';
import { Cv } from 'src/Entities/cv.entity';
import { JobEntity } from 'src/Entities/job.entity';
import { CITY_MAPPING, JobService, SCORING_CANDIDATE_LIMIT } from 'src/job/job.service';
import { CvSummaryDetails } from './dto/cv-summary.dto';
import { PublicCvLimitsService } from './public-cv-limits.service';

export const PUBLIC_CV_SEARCHES_PER_HOUR = 30;
const RESULT_CACHE_SEC = 3600;
/** Every candidate job is scored; only strong matches are shown. */
const MIN_MATCH = 60;

export interface PublicCvMatchedJob {
  id: number;
  vacancy: string;
  company: string;
  location: string;
  link: string;
  publishDate: string;
  deadline: string;
  page: number;
  companyLogo: string | null;
  companyKey: string | null;
  match: number;
  matchedKeywords: string[];
}

export interface PublicCvSearchResult {
  profile: { detectedRole: string; seniorityLevel: string };
  total: number;
  jobs: PublicCvMatchedJob[];
}

export function hashSearchToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Whole-word match that also treats Georgian letters as word characters. */
export function containsWord(text: string, term: string): boolean {
  const t = term.trim().toLowerCase();
  if (!t) return false;
  return new RegExp(`(^|[^a-z0-9\\u10A0-\\u10FF])${escapeRegex(t)}($|[^a-z0-9\\u10A0-\\u10FF])`, 'i').test(text);
}

/** Spellings of the same role word, folded to one form before titles and queries are compared. */
const ROLE_SPELLINGS: [RegExp, string][] = [
  [/front[\s-]?end|ფრონტ[\s-]?ენდ/g, 'frontend'],
  [/back[\s-]?end|ბე[კქ][\s-]?ენდ/g, 'backend'],
  [/full[\s-]?stack|ფულ[\s-]?სტე[კქ]/g, 'fullstack'],
];
/** Word stems (after stemWord) that name the same kind of job. */
const ROLE_SYNONYMS: Record<string, string> = {
  engineer: 'developer',
  programmer: 'developer',
  დეველოპერ: 'developer',
  ინჟინერ: 'developer',
  ინჟინრ: 'developer',
  პროგრამისტ: 'developer',
};
const GEORGIAN_ENDINGS = ['ების', 'ებით', 'ებს', 'ები', 'ის', 'ით', 'ად', 'ზე', 'ში', 'ს', 'ი'];

/** Drops a word's ending, so "დეველოპერის" and "დეველოპერი", or "developers" and "developer", compare equal. */
function stemWord(word: string): string {
  if (/[Ⴀ-ჿ]/.test(word)) {
    const ending = GEORGIAN_ENDINGS.find((e) => word.endsWith(e) && word.length - e.length >= 3);
    return ending ? word.slice(0, -ending.length) : word;
  }
  return word.length > 4 && word.endsWith('s') && !word.endsWith('ss') ? word.slice(0, -1) : word;
}

function roleWords(text: string): Set<string> {
  let t = text.toLowerCase();
  for (const [pattern, word] of ROLE_SPELLINGS) t = t.replace(pattern, word);
  const words = t.split(/[^a-z0-9Ⴀ-ჿ]+/).filter(Boolean).map(stemWord);
  return new Set(words.map((w) => ROLE_SYNONYMS[w] ?? w));
}

/**
 * Whether a title names the role a search query describes: every word of the query is in the
 * title, in any spelling, ending or language. "Frontend Developer" matches "Front-End Developer",
 * "უფროსი Frontend ინჟინერი" and "Frontend დეველოპერის პოზიცია", not "Frontend Team Lead".
 */
export function titleMatchesQuery(title: string, query: string): boolean {
  const queryWords = roleWords(query);
  if (queryWords.size === 0) return false;
  const titleWords = roleWords(title);
  return [...queryWords].every((w) => titleWords.has(w));
}

/** Whether a job's location is the candidate's preferred city, in Latin or Georgian ("Tbilisi" = "თბილისი"). */
function locationMatches(jobLocation: string, preference: string): boolean {
  const pref = preference.trim().toLowerCase();
  if (!pref || pref === 'not specified') return false;
  const loc = jobLocation.toLowerCase();
  const aliases = Object.entries(CITY_MAPPING).find(
    ([city, names]) => city === pref || names.some((n) => n.toLowerCase() === pref),
  );
  return (aliases ? [aliases[0], ...aliases[1]] : [pref]).some((name) => loc.includes(name.toLowerCase()));
}

/**
 * Below this many characters a description is a stub: jobs.ge often stores only a one-line
 * "company announces a vacancy, see the full text at <link>". No skill can be found in it, so
 * scoring it as "none of the CV's skills" hid jobs whose title matched the CV exactly.
 */
const STUB_DESCRIPTION_CHARS = 300;
/** Skill points for a stub description: half the primary-skill maximum, since it can't be checked. */
const STUB_SKILL_POINTS = 14;

const SENIORITY_WORDS: Record<string, string[]> = {
  Junior: ['junior', 'intern', 'trainee', 'უმცროსი', 'სტაჟიორი'],
  Mid: ['middle', 'mid-level', 'mid'],
  Senior: ['senior', 'უფროსი'],
  Lead: ['lead', 'head of', 'principal', 'architect', 'ხელმძღვანელი'],
  Principal: ['principal', 'architect', 'head of'],
};
export const LEVEL_ORDER = ['Junior', 'Mid', 'Senior', 'Lead', 'Principal'];

/**
 * Deterministic CV-to-job score (0-100), no AI call: role/title fit (50), skills (35),
 * seniority (10, negative when the title is clearly 2+ levels off), location (5).
 */
export function scoreJobForCv(
  job: Pick<JobEntity, 'vacancy' | 'location'> & {
    description?: string | null;
    /** Skills already found in the description by SQL (ScoringJob), used instead of the text */
    descriptionSkills?: string[];
    /** The description's length, when the text itself isn't passed (ScoringJob) */
    descriptionLength?: number | null;
  },
  summary: CvSummaryDetails,
): { match: number; matchedKeywords: string[] } {
  const title = (job.vacancy || '').toLowerCase();
  const body = `${title} ${(job.description || '').toLowerCase()}`;
  const foundInDescription = new Set(job.descriptionSkills ?? []);
  const hasSkill = (s: string) =>
    job.descriptionSkills
      ? containsWord(title, s) || foundInDescription.has((s || '').trim().toLowerCase())
      : containsWord(body, s);
  const keywords = new Set<string>();
  let score = 0;

  // Role / title fit
  const queryInTitle = (summary.searchQueries || []).find((q) => titleMatchesQuery(title, q));
  if (queryInTitle) {
    score += 50;
    keywords.add(queryInTitle.toLowerCase());
  } else {
    const roleTokens = (summary.detectedRole || '')
      .toLowerCase()
      .split(/[\s/,-]+/)
      .filter((t) => t.length > 2);
    const hits = roleTokens.filter((t) => containsWord(title, t));
    if (roleTokens.length > 0 && hits.length > 0) {
      score += Math.round((hits.length / roleTokens.length) * 35);
      hits.forEach((h) => keywords.add(h));
    }
  }

  // Skills
  const primaryHits = (summary.primarySkills || []).filter(hasSkill);
  const secondaryHits = (summary.secondarySkills || []).filter(hasSkill);
  const skillPoints = Math.min(primaryHits.length * 8, 28) + Math.min(secondaryHits.length * 3, 7);
  const descriptionLength = job.descriptionLength ?? (job.description || '').length;
  score += descriptionLength < STUB_DESCRIPTION_CHARS ? Math.max(skillPoints, STUB_SKILL_POINTS) : skillPoints;
  [...primaryHits, ...secondaryHits].forEach((s) => keywords.add(s.toLowerCase()));

  // Seniority
  const candidateLevel = LEVEL_ORDER.indexOf(summary.seniorityLevel);
  const titleLevels = LEVEL_ORDER.filter((lvl) => SENIORITY_WORDS[lvl].some((w) => containsWord(title, w)));
  if (titleLevels.length === 0 || candidateLevel < 0) {
    score += 5;
  } else {
    const distance = Math.min(...titleLevels.map((lvl) => Math.abs(LEVEL_ORDER.indexOf(lvl) - candidateLevel)));
    score += distance === 0 ? 10 : distance === 1 ? 4 : -15;
  }

  // Location
  const jobLocation = (job.location || '').toLowerCase();
  if (locationMatches(jobLocation, summary.locationPreference || '')) score += 5;
  else if (/remote|დისტანციურ/.test(jobLocation)) score += 5;

  return {
    match: Math.max(0, Math.min(100, score)),
    matchedKeywords: Array.from(keywords).slice(0, 6),
  };
}

@Injectable()
export class PublicCvSearchService {
  constructor(
    @InjectRepository(Cv)
    private readonly cvRepository: Repository<Cv>,
    private readonly jobService: JobService,
    private readonly limits: PublicCvLimitsService,
  ) {}

  async search(token: string | undefined): Promise<PublicCvSearchResult> {
    if (typeof token !== 'string' || !token) throw new UnauthorizedException('CV ვერ მოიძებნა, ატვირთეთ თავიდან');

    const cv = await this.cvRepository.findOne({
      where: { searchTokenHash: hashSearchToken(token), userId: IsNull() },
    });
    if (!cv) throw new UnauthorizedException('CV ვერ მოიძებნა, ატვირთეთ თავიდან');

    return this.searchByCv(cv);
  }

  /** Same search for a signed-in user's own CV (uploaded on the profile page). */
  async searchForUser(userId: number): Promise<PublicCvSearchResult> {
    const cv = await this.cvRepository.findOne({ where: { userId } });
    if (!cv) throw new NotFoundException('CV ვერ მოიძებნა, ატვირთეთ CV');
    return this.searchByCv(cv);
  }

  private async searchByCv(cv: Cv): Promise<PublicCvSearchResult> {
    await this.limits.consume(
      `search:cv:${cv.id}`,
      PUBLIC_CV_SEARCHES_PER_HOUR,
      3600,
      'ძიების ლიმიტი ამოიწურა, სცადეთ მოგვიანებით',
    );

    const summary = cv.summary;
    if (!summary?.searchQueries?.length) {
      throw new ConflictException('CV-ის ანალიზი ვერ მოხერხდა, ატვირთეთ CV თავიდან');
    }

    // Keyed on updatedAt so a re-upload never serves the previous CV's results;
    // the version is bumped whenever the ranking rules change.
    const cacheKey = `search:v4:${cv.id}:${cv.updatedAt.getTime()}`;
    let ranked = await this.limits.getJson<PublicCvMatchedJob[]>(cacheKey);
    if (!ranked) {
      const candidates = await this.jobService.findAllByQuery(summary.searchQueries, {
        limit: SCORING_CANDIDATE_LIMIT,
        forScoring: true,
        skillTerms: [...(summary.primarySkills || []), ...(summary.secondarySkills || [])],
      });
      ranked = candidates
        .map((job) => ({ job, ...scoreJobForCv(job, summary) }))
        .filter((r) => r.match >= MIN_MATCH)
        .sort((a, b) => b.match - a.match)
        .map(({ job, match, matchedKeywords }) => ({
          id: job.id,
          vacancy: job.vacancy,
          company: job.company,
          location: job.location,
          link: job.link,
          publishDate: job.publishDate,
          deadline: job.deadline,
          page: job.page,
          companyLogo: job.companyLogo ?? null,
          companyKey: job.companyKey ?? null,
          match,
          matchedKeywords,
        }));
      await this.limits.setJson(cacheKey, ranked, RESULT_CACHE_SEC);
    }

    return {
      profile: { detectedRole: summary.detectedRole, seniorityLevel: summary.seniorityLevel },
      total: ranked.length,
      jobs: ranked,
    };
  }
}
