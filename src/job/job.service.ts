import { Injectable, NotFoundException, Logger, ConflictException, ForbiddenException, OnModuleInit } from '@nestjs/common';
import { CreateJobDto } from './dto/create-job.dto';
import { UpdateJobDto } from './dto/update-job.dto';
import { Brackets, ILike, In, LessThan, Repository } from 'typeorm';
import { JobEntity } from 'src/Entities/job.entity';
import { ScrapedJobEntity } from 'src/Entities/scraped-job.entity';
import { InjectRepository } from '@nestjs/typeorm';
import { FilterJobDto } from './dto/filter-job.dto';
import { JobsGeScraperService, JobData } from '../scrapers/jobs-ge.scraper';
import { HrGeScraperService } from '../scrapers/hr-ge-scraper.service';
import { AworkGeScraperService } from '../scrapers/awork-ge.scraper';
import { MyjobsGeScraperService } from '../scrapers/myjobs-ge.scraper';
import { LinkedinScraperService, LinkedinScraperOptions } from '../scrapers/linkedin.scraper';
import { countJobsByPortal } from './portal-counts';
import * as crypto from 'crypto';
import { CompanyLogoService } from 'src/companies/company-logo.service';
import { companyKey } from 'src/companies/company-key';
import { LogoCandidate } from 'src/companies/company-logo';
import { cleanJobTitle, isGeorgianLinkedinJob } from './listing-quality';
import { extractJobSalary } from './salary';
import { extractApplyEmail } from './apply-email';
import { BLOCKED_COMPANY_KEYS, isBlockedCompany } from './blocked-companies';
import { hasSearchCriterion, MAX_SEARCH_RESULTS } from './search-limits';
import { categorizeJob, JOB_CATEGORIES, JOB_CATEGORY_KEYS, toCategoryColumn } from './job-category';

export interface LinkedinDuplicateCheckResult {
  nonDuplicatedJobs: JobData[];
  nonDuplicatedCount: number;
  duplicatesCount: number;
  totalScraped: number;
  comparedAgainstCount: number;
  insertedToDbCount: number;
  savedToDb: boolean;
  duplicates: {
    linkedinJob: JobData;
    matchedWith?: any;
    matchedSignature: string;
    reason: string;
  }[];
  jobs: JobData[];
  totalJobs: number;
}

export type ScrapeSource = 'hrge' | 'jobsge' | 'awork' | 'myjobs' | 'linkedin';

export const SCRAPE_SOURCE_PRIORITY: ScrapeSource[] = ['hrge', 'jobsge', 'awork', 'myjobs', 'linkedin'];

export interface ScrapeSourceResult {
  source: ScrapeSource;
  scraped: number;
}

export interface MergeSourceResult {
  source: ScrapeSource;
  staged: number;
  duplicatesRemoved: number;
  inserted: number;
}

export interface MergeResult {
  runId: string;
  totalInserted: number;
  perSource: MergeSourceResult[];
}

export const CITY_MAPPING: { [city: string]: string[] } = {
  'თბილისი': [
    'თბილისი', 'tbilisi', 'საბურთალო', 'დიღომი', 'ვარკეთილი', 'გლდანი', 'ისანი', 'სამგორი',
    'ვაკე', 'ვერა', 'მთაწმინდა', 'ლილო', 'ორხევი', 'ავჭალა', 'სანზონა', 'თემქა', 'დიდუბე',
    'ნუცუბიძე', 'წერეთელი', 'ერისთავი', 'პეკინი', 'დადიანი', 'მარჯანიშვილი', 'მელიქიშვილი',
    'ვაჟა-ფშაველა', 'ასათიანი', 'დელისი', 'ჯიქია', 'ბაგები', 'წავკისი', 'კიკეთი', 'ოქროყანა',
    'ორთაჭალა', 'ნავთლუღი', 'ზაჰესი', 'წყნეთი', 'სითი მოლი', 'გალერია', 'ისთ ფოინთი',
    'თბილისი მოლი', 'აეროპორტი', 'ეროვნული სტადიონი', 'გლდანულა', 'ვარკეთილის', 'ცინცაძე',
    'ქარვასლა', 'outlet village', 'აუთლეთ ვილიჯი', 'მეტრომშენი', 'სავაჭრო ცენტრი',
    'უნივერსიტეტის ქუჩა', 'ვაზისუბანი', 'აღმაშენებლის ექსპატ სერვისცენტრი', 'წერეთლის ს/ც 3',
    'ცხვარიჭამია', 'დიღმის მასივი', 'დიღმის ს/ც 2', 'დიდი დიღმის ს/ც 1', 'ორთაჭალის ს/ც 1',
    'ფულ & ბეარ'
  ],
  'ბათუმი': ['ბათუმი', 'batumi'],
  'ქუთაისი': ['ქუთაისი', 'kutaisi'],
  'რუსთავი': ['რუსთავი', 'rustavi'],
  'გორი': ['გორი', 'gori'],
  'ზუგდიდი': ['ზუგდიდი', 'zugdidi'],
  'ფოთი': ['ფოთი', 'poti'],
  'თელავი': ['თელავი', 'telavi'],
  'ახალციხე': ['ახალციხე', 'akhaltsikhe'],
  'ოზურგეთი': ['ოზურგეთი', 'ozurgeti'],
  'მცხეთა': ['მცხეთა', 'mtskheta'],
  'სიღნაღი': ['სიღნაღი', 'sighnaghi']
};

export function getSearchVariants(term: string): string[] {
  const t = term.trim().toLowerCase();
  if (!t) return [];
  const variants = new Set<string>([t]);

  // Georgian suffixes
  if (/[ა-ჰ]/.test(t)) {
    const georgianSuffixes = [
      'ების', 'ებით', 'ებად', 'ებს', 'ები',
      'ური', 'ული', 'ის', 'ით', 'ად', 'მა', 'ზე', 'ში', 'ი'
    ];
    for (const suffix of georgianSuffixes) {
      if (t.endsWith(suffix) && t.length - suffix.length >= 3) {
        variants.add(t.slice(0, -suffix.length));
        break; // Only strip the longest matching suffix
      }
    }
  } else {
    // English suffixes
    const englishSuffixes = ['ies', 'ing', 'ers', 'er', 'ed', 'es', 's'];
    for (const suffix of englishSuffixes) {
      if (t.endsWith(suffix) && t.length - suffix.length >= 3) {
        variants.add(t.slice(0, -suffix.length));
        break;
      }
    }
  }

  return Array.from(variants);
}

export function escapeRegex(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function buildWordBoundaryRegex(term: string): string {
  const variants = getSearchVariants(term);
  const escaped = variants.map(escapeRegex).join('|');
  return `(^|[^a-zA-Z0-9\u10A0-\u10FF])(${escaped})`;
}

/**
 * Builds a regex that matches the query words together, in order, as a phrase.
 * Each word keeps its stem variants and may carry a word ending (e.g. "financial
 * analyst" matches "Financial Analysts" and "Financial / Analyst"), but the words
 * must be adjacent \u2014 "analyst" alone or "financial ... manager ... analyst" won't match.
 */
export function buildPhraseRegex(query: string): string {
  const words = query.trim().toLowerCase().split(/\s+/).filter((w) => w.length > 0);
  const wordChar = 'a-zA-Z0-9\u10A0-\u10FF';
  const parts = words.map((word, i) => {
    const group = `(${getSearchVariants(word).map(escapeRegex).join('|')})`;
    return i < words.length - 1 ? `${group}[${wordChar}]*` : group;
  });
  return `(^|[^${wordChar}])${parts.join(`[^${wordChar}]+`)}`;
}

const CURRENCY_WORDS = ['ლარი', 'ლარს', 'ლარამდე', 'ლარ', 'gel', 'lari', '₾', '$', 'usd', 'eur', '€'];
/** Most candidates the daily alerts / CV search score per user (best SQL relevance first). */
export const SCORING_CANDIDATE_LIMIT = 300;
/** Most CV skills checked against descriptions in SQL (each is one regex per returned row). */
const MAX_SCORING_SKILLS = 40;

/** A job as findAllByQuery({ forScoring: true }) returns it: no description, only the skills found in it. */
export type ScoringJob = Pick<
  JobEntity,
  'id' | 'vacancy' | 'company' | 'location' | 'link' | 'publishDate' | 'deadline' | 'page' | 'companyKey' | 'companyLogo'
> & {
  /** The requested skillTerms (lowercased) that the description contains as whole words. */
  descriptionSkills: string[];
  /** Characters in the description: a short one is a stub scoring can't judge skills from. */
  descriptionLength: number;
};

/** Postgres regex for containsWord's rule: a whole word, Georgian letters counting as word characters. */
function skillWordRegex(skill: string): string {
  return `(^|[^a-z0-9Ⴀ-ჿ])${escapeRegex(skill)}($|[^a-z0-9Ⴀ-ჿ])`;
}
const SALARY_KEYWORDS = ['ხელფას', 'ანაზღაურებ', 'salary', 'wage', 'compensation'];

/**
 * Splits a search query into a text part (matched against title/company/location)
 * and salary amounts (matched against salary mentions in the description).
 * "accountant 1500 ლარი" → { text: 'accountant', amounts: ['1500'] }
 */
export function parseSearchQuery(query: string): { text: string; amounts: string[] } {
  const normalized = query.trim().toLowerCase().replace(/(\d)\s*[-–—]\s*(\d)/g, '$1 $2');
  const amounts: string[] = [];
  const textWords: string[] = [];
  for (const token of normalized.split(/\s+/).filter((t) => t.length > 0)) {
    const stripped = token.replace(/^[$₾€]+|[$₾€]+$/g, '');
    if (/^\d[\d.,]*$/.test(stripped)) {
      amounts.push(stripped.replace(/[.,]/g, ''));
    } else if (!CURRENCY_WORDS.includes(token)) {
      textWords.push(token);
    }
  }
  return { text: textWords.join(' '), amounts };
}

/**
 * Matches a salary amount only where it appears as a salary in the description:
 * shortly after a salary keyword ("ანაზღაურება: 1 500 ლარი") or next to a currency
 * ("2,000 GEL", "$2000"). Thousands may be written as 1500, 1 500, 1,500 or 1.500.
 */
export function buildSalaryRegex(amount: string): string {
  const digits = amount.replace(/\D/g, '');
  const num = digits.length > 3 ? `${digits.slice(0, -3)}[ ,.]?${digits.slice(-3)}` : digits;
  const bounded = `(^|[^0-9])${num}([^0-9]|$)`;
  const keywords = SALARY_KEYWORDS.map(escapeRegex).join('|');
  const currencies = CURRENCY_WORDS.map(escapeRegex).join('|');
  return [
    `(${keywords})[^\n]{0,80}${bounded}`,
    `(^|[^0-9])${num}[ ]?(${currencies})`,
    `[$₾€][ ]?${num}([^0-9]|$)`,
  ].join('|');
}

/** If the query is a city name (Georgian or English), returns both spellings so "batumi" finds "ბათუმი". */
export function getCityNameVariants(text: string): string[] {
  const t = text.trim().toLowerCase();
  for (const [city, aliases] of Object.entries(CITY_MAPPING)) {
    const names = [city, ...aliases.slice(0, 2)].map((n) => n.toLowerCase());
    if (names.includes(t)) return Array.from(new Set(names));
  }
  return [];
}

@Injectable()
export class JobService implements OnModuleInit {
  private readonly logger = new Logger(JobService.name);
  private citiesCache: { location: string; count: number }[] | null = null;
  private categoriesCache: { category: string; count: number }[] | null = null;

  constructor(
    private readonly scraperService: JobsGeScraperService,
    private readonly hrGeScraperService: HrGeScraperService,
    private readonly aworkGeScraperService: AworkGeScraperService,
    private readonly myjobsGeScraperService: MyjobsGeScraperService,
    private readonly linkedinScraperService: LinkedinScraperService,
    @InjectRepository(JobEntity) 
    private readonly jobRepo: Repository<JobEntity>,
    @InjectRepository(ScrapedJobEntity)
    private readonly scrapedJobRepo: Repository<ScrapedJobEntity>,
    private readonly companyLogoService: CompanyLogoService,
  ) {

  }
  async create(createJobDto: CreateJobDto) {
    if (isBlockedCompany(createJobDto.company)) {
      throw new ForbiddenException('This company asked not to have its vacancies listed');
    }
    if (!createJobDto.fingerprint) {
      const normalizedVacancy = this.normalizeText(createJobDto.vacancy);
      const normalizedCompany = this.normalizeText(createJobDto.company);
      const normalizedLocation = this.normalizeText(createJobDto.location);
      const sig = `${normalizedVacancy}|${normalizedCompany}|${normalizedLocation}`;
      createJobDto.fingerprint = crypto.createHash('md5').update(sig).digest('hex');
    }
    createJobDto.page ??= 1;
    try {
      const job = await this.jobRepo.save({
        ...createJobDto,
        companyKey: companyKey(createJobDto.company),
        salary: extractJobSalary(createJobDto),
        applyEmail: extractApplyEmail(createJobDto.description),
        categories: toCategoryColumn(categorizeJob(createJobDto.vacancy)),
      });
      await this.companyLogoService.register([createJobDto.company], []).catch(() => {});
      this.invalidateListCaches();
      return job;
    } catch (err: any) {
      if (err?.code === '23505') { // unique_violation (link or fingerprint)
        throw new ConflictException('A job with the same link or fingerprint already exists');
      }
      throw err;
    }
  }

  onModuleInit() {
    // In the background: startup doesn't wait for it
    void this.fillMissingSalaries().catch((e) => this.logger.error(`Salary fill failed: ${e.message}`));
    void this.fillMissingCategories().catch((e) => this.logger.error(`Category fill failed: ${e.message}`));
    void this.fillMissingApplyEmails().catch((e) => this.logger.error(`Apply email fill failed: ${e.message}`));
  }

  /**
   * Works out the quick-apply address of jobs that don't have one stored yet (saved before the
   * column existed), a batch at a time. To recompute every job after changing extractApplyEmail,
   * set the column to NULL and restart.
   */
  async fillMissingApplyEmails(batchSize = 500): Promise<number> {
    let filled = 0;
    for (;;) {
      const jobs = await this.jobRepo
        .createQueryBuilder('job')
        .select(['job.id', 'job.description'])
        .where('job.applyEmail IS NULL')
        .orderBy('job.id', 'ASC')
        .take(batchSize)
        .getMany();
      if (!jobs.length) break;

      await this.jobRepo.query(
        `UPDATE job_entity AS j SET "applyEmail" = v.email
         FROM (SELECT * FROM unnest($1::int[], $2::varchar[]) AS t(id, email)) AS v
         WHERE j.id = v.id`,
        [jobs.map((job) => job.id), jobs.map((job) => extractApplyEmail(job.description))],
      );
      filled += jobs.length;
    }
    if (filled) this.logger.log(`Apply email worked out for ${filled} jobs`);
    return filled;
  }

  /**
   * Works out the categories of jobs that don't have them stored yet (saved before the column
   * existed), a batch at a time. To recompute every job after changing the keywords in
   * job-category.ts, set the column to NULL and restart.
   */
  async fillMissingCategories(batchSize = 1000): Promise<number> {
    let filled = 0;
    for (;;) {
      const jobs = await this.jobRepo
        .createQueryBuilder('job')
        .select(['job.id', 'job.vacancy'])
        .where('job.categories IS NULL')
        .orderBy('job.id', 'ASC')
        .take(batchSize)
        .getMany();
      if (!jobs.length) break;

      await this.jobRepo.query(
        `UPDATE job_entity AS j SET categories = v.categories
         FROM (SELECT * FROM unnest($1::int[], $2::varchar[]) AS t(id, categories)) AS v
         WHERE j.id = v.id`,
        [jobs.map((job) => job.id), jobs.map((job) => toCategoryColumn(categorizeJob(job.vacancy)))],
      );
      filled += jobs.length;
    }
    if (filled) {
      this.categoriesCache = null;
      this.logger.log(`Categories worked out for ${filled} jobs`);
    }
    return filled;
  }

  private invalidateListCaches() {
    this.citiesCache = null;
    this.categoriesCache = null;
  }

  /**
   * Works out the salary of jobs that don't have one stored yet (saved before the column existed),
   * a batch at a time. No AI: text matching only. To recompute every job after changing
   * extractJobSalary, set the column to NULL and restart.
   */
  async fillMissingSalaries(batchSize = 500): Promise<number> {
    let filled = 0;
    for (;;) {
      const jobs = await this.jobRepo
        .createQueryBuilder('job')
        .select(['job.id', 'job.vacancy', 'job.description'])
        .where('job.salary IS NULL')
        .orderBy('job.id', 'ASC')
        .take(batchSize)
        .getMany();
      if (!jobs.length) break;

      const values = jobs.map((job) => ({ id: job.id, salary: extractJobSalary(job) }));
      // One statement per batch
      await this.jobRepo.query(
        `UPDATE job_entity AS j SET salary = v.salary
         FROM (SELECT * FROM unnest($1::int[], $2::varchar[]) AS t(id, salary)) AS v
         WHERE j.id = v.id`,
        [values.map((v) => v.id), values.map((v) => v.salary)],
      );
      filled += jobs.length;
    }
    if (filled) this.logger.log(`Salary worked out for ${filled} jobs`);
    return filled;
  }

  async scrapper() {
    const res = await this.scraperService.scrapeJobs('', 1, {
      fetchDescriptions: true,
      descriptionDelay: 1500,      // 1.5s between each detail page
      descriptionBatchSize: 10,
      maxPages: 17
    });
    if (res?.jobs?.length > 0) {
      await this.insertMany(res.jobs);
    }
  }


  async insertMany(createJobDto: CreateJobDto[]) {
    // Every scraper saves through here: companies that opted out never reach the table
    const values = createJobDto.filter((dto) => !isBlockedCompany(dto.company)).map(dto => {
      if (!dto.fingerprint) {
        const normalizedVacancy = this.normalizeText(dto.vacancy);
        const normalizedCompany = this.normalizeText(dto.company);
        const normalizedLocation = this.normalizeText(dto.location);
        const sig = `${normalizedVacancy}|${normalizedCompany}|${normalizedLocation}`;
        dto.fingerprint = crypto.createHash('md5').update(sig).digest('hex');
      }
      return {
        ...dto,
        companyKey: companyKey(dto.company),
        salary: extractJobSalary(dto),
        applyEmail: extractApplyEmail(dto.description),
        categories: toCategoryColumn(categorizeJob(dto.vacancy)),
      };
    });

    const chunkSize = 500;
    for (let i = 0; i < values.length; i += chunkSize) {
      const chunk = values.slice(i, i + chunkSize);
      await this.jobRepo
        .createQueryBuilder()
        .insert()
        .into(JobEntity)
        .values(chunk)
        .orIgnore() // skips duplicates based on unique link/fingerprint constraints
        .execute();
    }
    this.invalidateListCaches();
  }

  async findDuplicates() {
    // Group by link and count occurrences
    const duplicates = await this.jobRepo
      .createQueryBuilder('job')
      .select('job.link', 'link')
      .addSelect('COUNT(job.id)', 'count')
      .groupBy('job.link')
      .having('COUNT(job.id) > 1')
      .getRawMany();

    return duplicates; // returns array of { link: '...', count: 2 }
  }
  /**
   * Vacancy search. Job Up is a search, not a catalogue: nothing comes back without something to
   * search for (a query, city, category or "salary shown"), and never more than MAX_SEARCH_RESULTS
   * per search, so the whole table can't be paged through.
   */
  async findAll(filterDto: FilterJobDto, options: { descriptionMatches?: boolean } = {}) {
    const { query, page = 1, limit = 10, source, location, publishDate, salary, category } = filterDto;
    const skip = (page - 1) * limit;
    const take = Math.min(limit, MAX_SEARCH_RESULTS - skip);

    if (!hasSearchCriterion(filterDto) || take <= 0) {
      const [totalRecords, portalCounts] = await Promise.all([this.jobRepo.count(), countJobsByPortal(this.jobRepo)]);
      return {
        jobs: [],
        counts: { totalRecords, filteredRecords: take <= 0 ? MAX_SEARCH_RESULTS : 0, ...portalCounts },
        page,
        limit,
      };
    }

    const qb = this.jobRepo.createQueryBuilder('job');

    let hasFilter = false;
    /** The "title, company or city" condition, kept to tell description-only matches apart afterwards */
    let headMatch: string | null = null;

    if (query && query.trim().length > 0) {
      hasFilter = true;

      // Text is searched in title, company and location. The description is searched for salary
      // amounts ("developer 2000" = developer jobs paying 2000) and, when `descriptionMatches` is on
      // (the home page search), for the text too: those come after every other match, flagged.
      const { text, amounts } = parseSearchQuery(query);

      amounts.forEach((amount, i) => {
        qb.andWhere(`job.description ~* :salaryRegex${i}`, { [`salaryRegex${i}`]: buildSalaryRegex(amount) });
      });

      if (text) {
        // The whole text must appear together as a phrase \u2014 words are not matched separately
        qb.setParameter('phraseRegex', buildPhraseRegex(text));

        const locationConds = ['job.location ~* :phraseRegex'];
        getCityNameVariants(text).forEach((name, i) => {
          locationConds.push(`LOWER(job.location) LIKE :cityName${i}`);
          qb.setParameter(`cityName${i}`, `%${name}%`);
        });
        const locationMatch = `(${locationConds.join(' OR ')})`;

        headMatch = `(job.vacancy ~* :phraseRegex OR job.company ~* :phraseRegex OR ${locationMatch})`;
        qb.andWhere(options.descriptionMatches ? `(${headMatch} OR job.description ~* :phraseRegex)` : headMatch);

        // Strict tiers: title > company > location > (only if asked) description, newest first within a tier
        qb.orderBy(
          `CASE
            WHEN job.vacancy ~* :phraseRegex THEN 3
            WHEN job.company ~* :phraseRegex THEN 2
            ${options.descriptionMatches ? `WHEN ${locationMatch} THEN 1\n            ELSE 0` : 'ELSE 1'}
          END`,
          'DESC'
        );
        qb.addOrderBy('job.id', 'DESC');
      } else {
        qb.orderBy('job.id', 'DESC');
      }
    } else {
      qb.orderBy('job.id', 'DESC');
    }

    if (source && source.trim().length > 0) {
      hasFilter = true;
      const lowerSource = source.trim().toLowerCase();
      if (lowerSource === 'hr.ge' || lowerSource === 'hrge') {
        qb.andWhere(
          new Brackets((qbSource) => {
            qbSource.where('job.link LIKE :hrGe', { hrGe: '%hr.ge%' })
                    .orWhere('job.link LIKE :cvGe', { cvGe: '%cv.ge%' })
                    .orWhere('job.link LIKE :doctorGe', { doctorGe: '%doctor.ge%' })
                    .orWhere('job.link LIKE :chefsGe', { chefsGe: '%chefs.ge%' });
          })
        );
      } else if (lowerSource === 'awork' || lowerSource === 'awork.ge' || lowerSource === 'aworkge') {
        qb.andWhere('job.link LIKE :sourcePattern', { sourcePattern: '%awork%' });
      } else if (lowerSource === 'jobs.ge' || lowerSource === 'jobsge') {
        qb.andWhere('job.link LIKE :sourcePattern', { sourcePattern: '%jobs.ge%' })
          .andWhere('job.link NOT LIKE :notMyjobsPattern', { notMyjobsPattern: '%myjobs%' });
      } else if (lowerSource === 'myjobs' || lowerSource === 'myjobs.ge' || lowerSource === 'myjobsge') {
        qb.andWhere('job.link LIKE :sourcePattern', { sourcePattern: '%myjobs%' });
      } else if (lowerSource === 'linkedin' || lowerSource === 'linkedin.com' || lowerSource === 'linkedinge') {
        qb.andWhere('job.link LIKE :sourcePattern', { sourcePattern: '%linkedin%' });
      } else {
        qb.andWhere('job.link LIKE :sourcePattern', { sourcePattern: `%${lowerSource}%` });
      }
    }

    if (location && location.trim().length > 0) {
      hasFilter = true;
      const trimmedLoc = location.trim();
      const searchKey = trimmedLoc.toLowerCase();
      const mappingKey = Object.keys(CITY_MAPPING).find(
        key => key.toLowerCase() === searchKey || CITY_MAPPING[key].some(kw => kw.toLowerCase() === searchKey)
      );
      const mappedKeywords = mappingKey ? CITY_MAPPING[mappingKey] : null;

      if (mappedKeywords && mappedKeywords.length > 0) {
        qb.andWhere(
          new Brackets((qbLoc) => {
            mappedKeywords.forEach((kw, idx) => {
              const paramName = `locKw${idx}`;
              if (idx === 0) {
                qbLoc.where(`LOWER(job.location) LIKE :${paramName}`, { [paramName]: `%${kw.toLowerCase()}%` });
              } else {
                qbLoc.orWhere(`LOWER(job.location) LIKE :${paramName}`, { [paramName]: `%${kw.toLowerCase()}%` });
              }
            });
          })
        );
      } else {
        qb.andWhere('LOWER(job.location) LIKE :location', { location: `%${searchKey}%` });
      }
    }

    if (publishDate && publishDate.trim().length > 0) {
      hasFilter = true;
      qb.andWhere(
        `CASE 
          WHEN TRIM(job.publishDate) ~ '^\\d{2}/\\d{2}/\\d{4}$' 
          THEN TO_DATE(TRIM(job.publishDate), 'DD/MM/YYYY') 
          WHEN TRIM(job.publishDate) ~ '^\\d{4}-\\d{2}-\\d{2}'
          THEN TO_DATE(SUBSTRING(TRIM(job.publishDate) FROM 1 FOR 10), 'YYYY-MM-DD')
          ELSE NULL 
        END >= :publishDate::date`,
        { publishDate: publishDate.trim() }
      );
    }

    // Only vacancies that state an amount: the same stored salary the list shows (null = not worked out yet)
    if (salary === 'true' || salary === '1') {
      hasFilter = true;
      qb.andWhere("job.salary IS NOT NULL AND job.salary <> ''");
    }

    // One title category (see job-category.ts); unknown keys are ignored rather than matching nothing
    const categoryKey = category?.trim();
    if (categoryKey && JOB_CATEGORY_KEYS.includes(categoryKey)) {
      hasFilter = true;
      qb.andWhere('job.categories LIKE :categoryLike', { categoryLike: `%,${categoryKey},%` });
    }

    const [jobs, filteredRecords] = await qb.take(take).skip(skip).getManyAndCount();
    const [totalRecords, portalCounts] = await Promise.all([
      this.jobRepo.count(),
      countJobsByPortal(this.jobRepo),
    ]);

    // Which of this page's vacancies matched only in the description (not title, company or city)
    const descriptionOnly = new Set<number>();
    if (options.descriptionMatches && headMatch && jobs.length) {
      const rows = await this.jobRepo
        .createQueryBuilder('job')
        .select('job.id', 'id')
        .where('job.id IN (:...ids)', { ids: jobs.map((job) => job.id) })
        .andWhere(`NOT ${headMatch}`)
        .setParameters(qb.getParameters())
        .getRawMany<{ id: number }>();
      rows.forEach((row) => descriptionOnly.add(Number(row.id)));
    }

    return {
      // Results are a list of vacancies, not copies of them: no descriptions (the vacancy's modal
      // fetches its own). Server-rendered pages embed this response, so it would end up in their HTML.
      jobs: jobs.map(({ description: _description, ...job }) =>
        options.descriptionMatches ? { ...job, matchedIn: descriptionOnly.has(job.id) ? ('description' as const) : ('title' as const) } : job,
      ),
      counts: {
        totalRecords,
        // What this search can show, not everything that matched
        filteredRecords: Math.min(hasFilter ? filteredRecords : totalRecords, MAX_SEARCH_RESULTS),
        ...portalCounts,
      },
      page,
      limit,
    };
  }

  /**
   * `limit` defaults to 60; pass null to return every matching job.
   * forScoring: return slim rows (ScoringJob) without the description. Postgres checks skillTerms
   * against the description and returns only the ones found, in descriptionSkills. Full rows
   * (whole descriptions) for every user every day were the bulk of the database's egress bill.
   */
  async findAllByQuery(
    query: string | string[],
    options?: { limit?: number | null; excludeIds?: number[]; forScoring?: false },
  ): Promise<JobEntity[]>;
  async findAllByQuery(
    query: string | string[],
    options: { limit?: number | null; excludeIds?: number[]; forScoring: true; skillTerms?: string[] },
  ): Promise<ScoringJob[]>;
  async findAllByQuery(
    query: string | string[],
    options: { limit?: number | null; excludeIds?: number[]; forScoring?: boolean; skillTerms?: string[] } = {},
  ): Promise<JobEntity[] | ScoringJob[]> {
    const rawQueries = (Array.isArray(query) ? query : [query])
      .filter((q) => typeof q === 'string' && q.trim().length > 0);

    if (rawQueries.length === 0) return [];

    const qb = this.jobRepo.createQueryBuilder('job');

    const phrases: string[] = [];
    const termSet = new Set<string>();

    const expandTermVariants = (t: string): string[] => {
      const variants = new Set<string>([t]);
      if (t.includes('-')) {
        variants.add(t.replace(/-/g, ''));
        variants.add(t.replace(/-/g, ' '));
      } else {
        // Titles spell these several ways, in both scripts ("Front End", "ფრონტენდ დეველოპერი")
        if (t === 'frontend') ['front-end', 'front end', 'ფრონტენდ', 'ფრონტ-ენდ'].forEach((v) => variants.add(v));
        if (t === 'backend') ['back-end', 'back end', 'ბექენდ', 'ბეკენდ', 'ბექ-ენდ'].forEach((v) => variants.add(v));
        if (t === 'fullstack') ['full-stack', 'full stack', 'ფულსტეკ', 'ფულ-სტეკ'].forEach((v) => variants.add(v));
      }
      return Array.from(variants);
    };

    for (const raw of rawQueries) {
      const trimmed = raw.trim().toLowerCase();
      if (!trimmed) continue;

      // Add original phrase and hyphen variants if applicable
      phrases.push(trimmed);
      for (const variant of expandTermVariants(trimmed)) {
        if (!phrases.includes(variant)) phrases.push(variant);
      }

      const terms = trimmed.split(/[\s,]+/).filter((t) => t.length > 0);
      for (const term of terms) {
        for (const variant of expandTermVariants(term)) {
          termSet.add(variant);
        }
      }
    }

    const uniqueTerms = Array.from(termSet);
    if (uniqueTerms.length === 0) return [];

    const termRegexParams: string[] = [];
    uniqueTerms.forEach((term, i) => {
      const param = `searchTerm${i}`;
      qb.setParameter(param, buildWordBoundaryRegex(term));
      termRegexParams.push(param);
    });

    const phraseRegexParams: string[] = [];
    phrases.forEach((phrase, i) => {
      const param = `wholePhrase${i}`;
      const likeParam = `wholePhraseLike${i}`;
      qb.setParameter(param, `(^|[^a-zA-Z0-9\u10A0-\u10FF])(${escapeRegex(phrase)})`);
      qb.setParameter(likeParam, `%${phrase}%`);
      phraseRegexParams.push(param);
    });

    // WHERE clause matches any term with word boundary
    qb.where(
      new Brackets((qb2) => {
        termRegexParams.forEach((param, i) => {
          const cond = `(job.vacancy ~* :${param} OR job.company ~* :${param} OR job.description ~* :${param})`;
          if (i === 0) {
            qb2.where(cond);
          } else {
            qb2.orWhere(cond);
          }
        });
      })
    );

    const titleConds = termRegexParams.map((p) => `job.vacancy ~* :${p}`).join(' OR ');
    const companyConds = termRegexParams.map((p) => `job.company ~* :${p}`).join(' OR ');

    const boostClauses: string[] = [];

    // 1. Whole phrase boosts
    phrases.forEach((_, i) => {
      const phraseParam = `wholePhrase${i}`;
      const likeParam = `wholePhraseLike${i}`;
      boostClauses.push(
        `CASE WHEN job.vacancy ~* :${phraseParam} OR LOWER(job.vacancy) LIKE :${likeParam} THEN 50000 ELSE 0 END`,
        `CASE WHEN job.company ~* :${phraseParam} OR LOWER(job.company) LIKE :${likeParam} THEN 500 ELSE 0 END`,
        `CASE WHEN job.description ~* :${phraseParam} OR LOWER(job.description) LIKE :${likeParam} THEN 10 ELSE 0 END`
      );
    });

    // 2. Individual term boosts
    termRegexParams.forEach((param) => {
      boostClauses.push(
        `CASE WHEN job.vacancy ~* :${param} THEN 5000 ELSE 0 END`,
        `CASE WHEN job.company ~* :${param} THEN 50 ELSE 0 END`,
        `CASE WHEN job.description ~* :${param} THEN 1 ELSE 0 END`
      );
    });

    // Priority ordering: Title > Company > Description
    const orderScoreSql = `(
      CASE 
        WHEN (${titleConds}) THEN 1000000
        WHEN (${companyConds}) THEN 10000
        ELSE 100
      END + (${boostClauses.join(' + ')})
    )`;

    qb.andWhere(`${orderScoreSql} >= 100`);
    if (options.excludeIds?.length) {
      qb.andWhere('NOT (job.id = ANY(:excludeIds))', { excludeIds: options.excludeIds });
    }
    qb.orderBy(orderScoreSql, 'DESC');
    qb.addOrderBy('job.id', 'DESC');
    if (options.limit !== null) qb.limit(options.limit ?? 60);

    if (!options.forScoring) return qb.getMany();

    // Matching above still runs on the full description inside Postgres, and so does the skill
    // check below: only the names of the skills found come back, never the description itself.
    const skills = Array.from(
      new Set((options.skillTerms ?? []).map((s) => (s || '').trim().toLowerCase()).filter(Boolean)),
    ).slice(0, MAX_SCORING_SKILLS);

    qb.select('job.id', 'id')
      .addSelect('job.vacancy', 'vacancy')
      .addSelect('job.company', 'company')
      .addSelect('job.location', 'location')
      .addSelect('job.link', 'link')
      .addSelect('job.publishDate', 'publishDate')
      .addSelect('job.deadline', 'deadline')
      .addSelect('job.page', 'page')
      .addSelect('job.companyKey', 'companyKey')
      .addSelect('job.companyLogo', 'companyLogo')
      .addSelect('COALESCE(LENGTH(job.description), 0)', 'descriptionLength');

    if (skills.length > 0) {
      // Indexes of the skills the description contains, e.g. {0,3}; same whole-word rule as containsWord
      const cases = skills.map((skill, i) => {
        qb.setParameter(`scoreSkill${i}`, skillWordRegex(skill));
        return `CASE WHEN job.description ~* :scoreSkill${i} THEN ${i} END`;
      });
      qb.addSelect(`array_remove(ARRAY[${cases.join(', ')}]::int[], NULL)`, 'skillHits');
    }

    const rows: (ScoringJob & { skillHits?: number[] | null })[] = await qb.getRawMany();
    return rows.map(({ skillHits, ...job }) => ({
      ...job,
      descriptionSkills: (skillHits ?? []).map((i) => skills[i]),
    }));
  }

  /** Active jobs per category, in JOB_CATEGORIES order, for the filter dropdown. One pass, cached. */
  async getJobsCountByCategory(): Promise<{ category: string; count: number }[]> {
    if (!this.categoriesCache) {
      const qb = this.jobRepo.createQueryBuilder('job').select(
        JOB_CATEGORIES.map((_, i) => `COUNT(*) FILTER (WHERE job.categories LIKE :cat${i})`).map((sql, i) => `${sql} AS c${i}`),
      );
      JOB_CATEGORIES.forEach(({ key }, i) => qb.setParameter(`cat${i}`, `%,${key},%`));
      const raw = await qb.getRawOne();
      this.categoriesCache = JOB_CATEGORIES.map(({ key }, i) => ({ category: key, count: Number(raw?.[`c${i}`] ?? 0) }));
    }
    return this.categoriesCache;
  }

  async getJobsCountByLocation(search?: string): Promise<{ location: string; count: number }[]> {
    if (!this.citiesCache) {
      const caseClauses: string[] = [];

      for (const [city, keywords] of Object.entries(CITY_MAPPING)) {
        const conditions = keywords
          .map(kw => `LOWER(job.location) LIKE '%${kw.replace(/'/g, "''").toLowerCase()}%'`)
          .join(' OR ');
        caseClauses.push(`WHEN ${conditions} THEN '${city}'`);
      }

      const caseExpression = `(CASE 
        ${caseClauses.join('\n        ')}
        ELSE NULL
      END)`;

      const rawStats = await this.jobRepo
        .createQueryBuilder('job')
        .select(caseExpression, 'location')
        .addSelect('COUNT(job.id)', 'count')
        .where(`${caseExpression} IS NOT NULL`)
        .groupBy(caseExpression)
        .orderBy('count', 'DESC')
        .getRawMany();

      this.citiesCache = rawStats.map(stat => ({
        location: stat.location,
        count: parseInt(stat.count, 10),
      }));
    }

    let result = [...this.citiesCache];

    if (search && search.trim().length > 0) {
      const query = search.trim().toLowerCase();
      result = result.filter(item => {
        const keywords = CITY_MAPPING[item.location] || [];
        return (
          item.location.toLowerCase().includes(query) ||
          keywords.some(kw => kw.toLowerCase().includes(query))
        );
      });
    }

    return result;
  }

  /**
   * Fixes listings already in the table: deletes LinkedIn postings outside Georgia (the country)
   * and strips requisition ids from titles. Runs after every merge; safe to run any time.
   */
  async cleanupListings(): Promise<{ foreignRemoved: number; titlesCleaned: number; blockedRemoved: number }> {
    // Companies that asked to be taken off the site, including rows saved before they were blocked
    const blockedRemoved = BLOCKED_COMPANY_KEYS.length
      ? ((await this.jobRepo
          .createQueryBuilder()
          .delete()
          .from(JobEntity)
          .where('"companyKey" = ANY(:keys)', { keys: [...BLOCKED_COMPANY_KEYS] })
          .execute()).affected ?? 0)
      : 0;

    const linkedin = await this.jobRepo
      .createQueryBuilder('job')
      .select(['job.id', 'job.vacancy', 'job.company', 'job.location'])
      .where('job.link LIKE :li', { li: '%linkedin%' })
      .getMany();
    const foreignIds = linkedin.filter((job) => !isGeorgianLinkedinJob(job)).map((job) => job.id);
    for (let i = 0; i < foreignIds.length; i += 500) {
      await this.jobRepo.delete({ id: In(foreignIds.slice(i, i + 500)) });
    }

    const withIds = await this.jobRepo
      .createQueryBuilder('job')
      .select(['job.id', 'job.vacancy'])
      .where('job.vacancy ~ :idPattern', { idPattern: '[(\\[][^)\\]]*[0-9]{4,}[^)\\]]*[)\\]]|#[0-9]{4,}' })
      .getMany();
    let titlesCleaned = 0;
    for (const job of withIds) {
      const cleaned = cleanJobTitle(job.vacancy);
      if (cleaned !== job.vacancy) {
        await this.jobRepo.update(job.id, { vacancy: cleaned });
        titlesCleaned++;
      }
    }

    if (foreignIds.length || titlesCleaned || blockedRemoved) this.invalidateListCaches();
    this.logger.log(
      `Listing cleanup: removed ${foreignIds.length} non-Georgian LinkedIn jobs and ${blockedRemoved} from blocked companies, cleaned ${titlesCleaned} titles`,
    );
    return { foreignRemoved: foreignIds.length, titlesCleaned, blockedRemoved };
  }

  /** The jobs that still exist among `ids`, in the order given (missing ones are left out). */
  async findByIds(ids: number[]): Promise<JobEntity[]> {
    if (ids.length === 0) return [];
    const jobs = await this.jobRepo.find({ where: { id: In(ids) } });
    const byId = new Map(jobs.map((job) => [job.id, job]));
    return ids.map((id) => byId.get(id)).filter((job): job is JobEntity => !!job);
  }

  async findOne(id: number) {
    const job = await this.jobRepo.findOne({ where: { id } });
    if (!job) {
      throw new NotFoundException(`Job with ID ${id} not found`);
    }
    return job;
  }

  async update(id: number, updateJobDto: UpdateJobDto) {
    const job = await this.jobRepo.findOne({ where: { id } })
    if (!job) {
      throw new NotFoundException(`Job with ID ${id} not found`);
    }
    const updated = Object.assign(job, updateJobDto)
    updated.salary = extractJobSalary(updated);
    updated.applyEmail = extractApplyEmail(updated.description);
    updated.categories = toCategoryColumn(categorizeJob(updated.vacancy));
    await this.jobRepo.save(updated)
    this.invalidateListCaches();
    return updated;
  }

  async remove(id: number) {
    const job = await this.jobRepo.findOne({ where: { id } })
    if (!job) {
      throw new NotFoundException(`Job with ID ${id} not found`);
    }
    const result = await this.jobRepo.remove(job);
    this.invalidateListCaches();
    return result;
  }

  async findOutdated(): Promise<JobEntity[]> {
    return await this.jobRepo
      .createQueryBuilder('job')
      .where(`
        (deadline IS NOT NULL AND TRIM(deadline) != '' AND 
          CASE 
            WHEN TRIM(deadline) ~ '^\\d{2}/\\d{2}/\\d{4}$' 
            THEN TO_DATE(TRIM(deadline), 'DD/MM/YYYY') < CURRENT_DATE 
            WHEN TRIM(deadline) ~ '^\\d{4}-\\d{2}-\\d{2}'
            THEN TO_DATE(SUBSTRING(TRIM(deadline) FROM 1 FOR 10), 'YYYY-MM-DD') < CURRENT_DATE
            ELSE false 
          END
        )
        OR 
        (
          (deadline IS NULL OR TRIM(deadline) = '') 
          AND (
            "publishDate" IS NOT NULL AND TRIM("publishDate") != '' AND
            CASE 
              WHEN TRIM("publishDate") ~ '^\\d{2}/\\d{2}/\\d{4}$' 
              THEN TO_DATE(TRIM("publishDate"), 'DD/MM/YYYY') < CURRENT_DATE - INTERVAL '1 month'
              WHEN TRIM("publishDate") ~ '^\\d{4}-\\d{2}-\\d{2}'
              THEN TO_DATE(SUBSTRING(TRIM("publishDate") FROM 1 FOR 10), 'YYYY-MM-DD') < CURRENT_DATE - INTERVAL '1 month'
              ELSE false 
            END
          )
        )
      `)
      .getMany();
  }

  async removeOutdated(): Promise<{ deletedCount: number }> {
    const result = await this.jobRepo
      .createQueryBuilder()
      .delete()
      .from(JobEntity)
      .where(`
        (deadline IS NOT NULL AND TRIM(deadline) != '' AND 
          CASE 
            WHEN TRIM(deadline) ~ '^\\d{2}/\\d{2}/\\d{4}$' 
            THEN TO_DATE(TRIM(deadline), 'DD/MM/YYYY') < CURRENT_DATE 
            WHEN TRIM(deadline) ~ '^\\d{4}-\\d{2}-\\d{2}'
            THEN TO_DATE(SUBSTRING(TRIM(deadline) FROM 1 FOR 10), 'YYYY-MM-DD') < CURRENT_DATE
            ELSE false 
          END
        )
        OR 
        (
          (deadline IS NULL OR TRIM(deadline) = '') 
          AND (
            "publishDate" IS NOT NULL AND TRIM("publishDate") != '' AND
            CASE 
              WHEN TRIM("publishDate") ~ '^\\d{2}/\\d{2}/\\d{4}$' 
              THEN TO_DATE(TRIM("publishDate"), 'DD/MM/YYYY') < CURRENT_DATE - INTERVAL '1 month'
              WHEN TRIM("publishDate") ~ '^\\d{4}-\\d{2}-\\d{2}'
              THEN TO_DATE(SUBSTRING(TRIM("publishDate") FROM 1 FOR 10), 'YYYY-MM-DD') < CURRENT_DATE - INTERVAL '1 month'
              ELSE false 
            END
          )
        )
      `)
      .execute();

    this.invalidateListCaches();
    return { deletedCount: result.affected || 0 };
  }

  async hardRemove() {
    const res = await this.jobRepo.clear();
    this.invalidateListCaches();
    return res;
  }

  async manualScrapper() {
    const res = await this.scraperService.scrapeJobs('', 1, {
      fetchDescriptions: true,
      descriptionDelay: 1500,      // 1.5s between each detail page
      descriptionBatchSize: 10,
      maxPages: 1
    });
    if (res?.jobs?.length > 0) {
      await this.insertMany(res.jobs);
    }
  }

  /**
   * Maps free-text location (any language, district names, "Tbilisi, Georgia") to a canonical city
   * from CITY_MAPPING. Returns '' when no known city is found (e.g. "Georgia", "Remote", empty).
   */
  private canonicalCity(location?: string | null): string {
    const text = this.normalizeText(location || '');
    if (!text) return '';
    for (const [city, keywords] of Object.entries(CITY_MAPPING)) {
      if (keywords.some((k) => {
        const kw = this.normalizeText(k);
        return kw && text.includes(kw);
      })) {
        return city;
      }
    }
    return '';
  }

  /**
   * A job counts as already seen when the same vacancy|company exists in the same city. If either side
   * has no recognizable city, the city can't distinguish them, so it counts as a match.
   */
  private isSeen(cities: Set<string> | undefined, city: string): boolean {
    if (!cities) return false;
    return !city || cities.has(city) || cities.has('');
  }

  private normalizeText(text: string): string {
    return (text || '')
      .toLowerCase()
      .replace(/[^a-z0-9\u10D0-\u10FF]/g, '')
      .trim();
  }

  async scrapeAndDeduplicatePreview(query = '') {
    this.logger.log(`Starting sequential preview scrape and deduplicate for query: "${query}"`);

    // 1. First scrape hr.ge fully
    this.logger.log('Step 1: Scraping HR.ge fully...');
    const hrGeJobs = await this.hrGeScraperService.scrapeAllJobs();

    // 2. Then scrape jobs.ge up to 17 pages
    this.logger.log('Step 2: Scraping jobs.ge up to 17 pages...');
    const jobsGeResult = await this.scraperService.scrapeJobs(query, 1, {
      fetchDescriptions: false,
    });

    // 3. Scrape awork.ge fully
    this.logger.log('Step 3: Scraping awork.ge fully...');
    const aworkRes = await this.aworkGeScraperService.scrapeAllJobs();
    const aworkJobs = aworkRes.jobs || [];

    const jobsGeJobs = jobsGeResult?.jobs || [];
    
    // Build set of signatures from jobs.ge and hr.ge to deduplicate awork.ge against them
    const otherSourceSignatures = new Set<string>();
    [...jobsGeJobs, ...hrGeJobs].forEach(job => {
      const v = this.normalizeText(job.vacancy);
      const c = this.normalizeText(job.company);
      if (v && c) {
        otherSourceSignatures.add(`${v}|${c}`);
      }
    });

    // Filter out awork.ge jobs that already exist on jobs.ge or hr.ge
    let aworkDuplicatesCount = 0;
    const filteredAworkJobs = aworkJobs.filter(job => {
      const v = this.normalizeText(job.vacancy);
      const c = this.normalizeText(job.company);
      const isDuplicate = otherSourceSignatures.has(`${v}|${c}`);
      if (isDuplicate) aworkDuplicatesCount++;
      return !isDuplicate;
    });

    const combined = [...jobsGeJobs, ...hrGeJobs, ...filteredAworkJobs];

    const uniqueMap = new Map<string, JobData>();

    for (const job of combined) {
      const normalizedVacancy = this.normalizeText(job.vacancy);
      const normalizedCompany = this.normalizeText(job.company);
      const normalizedLocation = this.normalizeText(job.location);

      const sig = `${normalizedVacancy}|${normalizedCompany}|${normalizedLocation}`;

      const existing = uniqueMap.get(sig);
      if (!existing) {
        uniqueMap.set(sig, job);
      } else {
        const currentDescLen = (job.description || '').length;
        const existingDescLen = (existing.description || '').length;
        if (currentDescLen > existingDescLen) {
          uniqueMap.set(sig, job);
        }
      }
    }

    const uniqueJobs = Array.from(uniqueMap.values());

    return {
      jobsGeCount: jobsGeJobs.length,
      hrGeCount: hrGeJobs.length,
      aworkGeOriginalCount: aworkJobs.length,
      aworkGeDuplicatesRemoved: aworkDuplicatesCount,
      aworkGeFilteredCount: filteredAworkJobs.length,
      aworkGeTotalAvailable: aworkRes.totalAvailable,
      totalCombined: combined.length,
      uniqueCount: uniqueJobs.length,
      jobs: uniqueJobs,
    };
  }

  /**
   * Scrapes a single source and stages the raw results in `scraped_job_entity` under the given run.
   * Nothing is written to the job table here; `mergeStagedJobs` dedupes across sources and the DB
   * once every source has finished, so sources can scrape in parallel.
   * Re-running a source for the same run replaces its previously staged rows (safe for retries).
   */
  async scrapeSourceToStaging(source: ScrapeSource, runId: string): Promise<ScrapeSourceResult> {
    this.logger.log(`Scraping source "${source}" (run ${runId})...`);

    let jobs: JobData[] = [];
    switch (source) {
      case 'hrge':
        jobs = await this.hrGeScraperService.scrapeAllJobs(1, {
          fetchDescriptions: false,
          delayBetweenRequests: 250,
        });
        break;
      case 'jobsge':
        jobs = (await this.scraperService.scrapeJobs('', 1, { fetchDescriptions: false }))?.jobs || [];
        break;
      case 'awork':
        jobs = (await this.aworkGeScraperService.scrapeAllJobs({ delayBetweenRequests: 250 })).jobs || [];
        break;
      case 'myjobs':
        jobs = (await this.myjobsGeScraperService.scrapeAllJobs({ delayBetweenRequests: 250 })).jobs || [];
        break;
      case 'linkedin':
        jobs = (await this.linkedinScraperService.scrapeAllGeorgiaJobs({ fetchDescriptions: false })).jobs || [];
        break;
      default:
        throw new Error(`Unknown scrape source "${source}"`);
    }

    await this.scrapedJobRepo.delete({ runId, source });

    const chunkSize = 500;
    for (let i = 0; i < jobs.length; i += chunkSize) {
      await this.scrapedJobRepo.insert(
        jobs.slice(i, i + chunkSize).map((job) => ({
          runId,
          source,
          vacancy: job.vacancy,
          location: job.location,
          company: job.company,
          link: job.link,
          publishDate: job.publishDate,
          deadline: job.deadline,
          page: job.page,
          description: job.description || null,
          companyLogo: job.companyLogo || null,
        })),
      );
    }

    const result: ScrapeSourceResult = { source, scraped: jobs.length };
    this.logger.log(`Source "${source}" staged: ${jobs.length} jobs`);
    return result;
  }

  /**
   * Merges all sources staged for a run into the job table.
   * Sources are processed in priority order. Each source is deduped (vacancy|company|city) against the
   * existing DB jobs and every higher-priority source, but not against itself, so multi-location
   * postings inside one source are preserved. Same title and company in a different city is a new job. Within a source, duplicates are collapsed by fingerprint.
   */
  async mergeStagedJobs(runId: string): Promise<MergeResult> {
    // Housekeeping: drop staging rows left behind by runs that never finished merging
    await this.scrapedJobRepo.delete({ createdAt: LessThan(new Date(Date.now() - 3 * 24 * 3600 * 1000)) });

    const existing = await this.jobRepo.find({ select: ['vacancy', 'company', 'location'] });
    const seen = new Map<string, Set<string>>();
    const markSeen = (signature: string, city: string) => {
      const cities = seen.get(signature);
      if (cities) cities.add(city);
      else seen.set(signature, new Set([city]));
    };
    for (const job of existing) {
      const v = this.normalizeText(job.vacancy);
      const c = this.normalizeText(job.company);
      if (v && c) markSeen(`${v}|${c}`, this.canonicalCity(job.location));
    }

    const perSource: MergeSourceResult[] = [];
    let totalInserted = 0;
    // Every company seen in this run and the logos the sources show for them (duplicates included:
    // a job dropped as a duplicate can still bring a better logo)
    const companies: string[] = [];
    const logoCandidates: LogoCandidate[] = [];

    for (const source of SCRAPE_SOURCE_PRIORITY) {
      const staged = await this.scrapedJobRepo.find({ where: { runId, source } });
      if (staged.length === 0) continue;
      for (const row of staged) {
        companies.push(row.company);
        if (row.companyLogo) logoCandidates.push({ company: row.company, source, url: row.companyLogo });
      }

      let duplicatesRemoved = 0;
      const byFingerprint = new Map<string, CreateJobDto>();
      const sourceSeen: { signature: string; city: string }[] = [];

      for (const row of staged) {
        row.vacancy = cleanJobTitle(row.vacancy);
        const v = this.normalizeText(row.vacancy);
        const c = this.normalizeText(row.company);
        const signature = `${v}|${c}`;
        const city = this.canonicalCity(row.location);
        if (v && c && this.isSeen(seen.get(signature), city)) {
          duplicatesRemoved++;
          continue;
        }

        const fingerprint = crypto
          .createHash('md5')
          .update(`${v}|${c}|${this.normalizeText(row.location)}`)
          .digest('hex');
        const current = byFingerprint.get(fingerprint);
        if (!current || (row.description || '').length > (current.description || '').length) {
          byFingerprint.set(fingerprint, {
            vacancy: row.vacancy,
            location: row.location,
            company: row.company,
            link: row.link,
            publishDate: row.publishDate,
            deadline: row.deadline,
            page: row.page,
            description: row.description ?? undefined,
            fingerprint,
          } as CreateJobDto);
        }
        if (v && c) sourceSeen.push({ signature, city });
      }

      // Later sources must see this source's jobs, but this source must not dedupe against itself
      for (const { signature, city } of sourceSeen) markSeen(signature, city);

      const uniqueJobs = Array.from(byFingerprint.values());
      if (uniqueJobs.length > 0) await this.insertMany(uniqueJobs);

      totalInserted += uniqueJobs.length;
      perSource.push({ source, staged: staged.length, duplicatesRemoved, inserted: uniqueJobs.length });
    }

    // Logos must never fail a merge
    await this.companyLogoService
      .register(companies, logoCandidates)
      .catch((error) => this.logger.error(`Company logos after run ${runId} failed: ${error.message}`));

    await this.scrapedJobRepo.delete({ runId });
    // Catches rows saved before these rules existed; must never fail a merge either
    await this.cleanupListings().catch((error) => this.logger.error(`Listing cleanup after run ${runId} failed: ${error.message}`));
    this.logger.log(`Merge for run ${runId} done: ${JSON.stringify(perSource)}`);
    return { runId, totalInserted, perSource };
  }

  /**
   * Scrapes awork.ge and checks each vacancy against existing database jobs / jobs.ge / hr.ge,
   * identifying and returning any duplicate postings found.
   */
  async checkAworkDuplicatesAgainstOtherSources() {
    this.logger.log('Checking awork.ge vacancies against jobs.ge and hr.ge...');

    const aworkRes = await this.aworkGeScraperService.scrapeAllJobs();
    const aworkJobs = aworkRes.jobs || [];

    // Fetch existing jobs from DB or scrape jobs.ge/hr.ge
    const existingDbJobs = await this.jobRepo.find({
      select: ['vacancy', 'company', 'location', 'link'],
    });

    const dbSignatures = new Set<string>();
    existingDbJobs.forEach(job => {
      const v = this.normalizeText(job.vacancy);
      const c = this.normalizeText(job.company);
      if (v && c) {
        dbSignatures.add(`${v}|${c}`);
      }
    });

    const duplicates: { aworkJob: JobData; matchedSignature: string }[] = [];
    const uniqueAworkJobs: JobData[] = [];

    aworkJobs.forEach(job => {
      const v = this.normalizeText(job.vacancy);
      const c = this.normalizeText(job.company);
      const sig = `${v}|${c}`;

      if (dbSignatures.has(sig)) {
        duplicates.push({ aworkJob: job, matchedSignature: sig });
      } else {
        uniqueAworkJobs.push(job);
      }
    });

    return {
      totalAworkJobsScraped: aworkJobs.length,
      duplicateCountFoundOnOtherSources: duplicates.length,
      uniqueAworkJobsRemainingCount: uniqueAworkJobs.length,
      duplicates,
      uniqueAworkJobs,
    };
  }

  /**
   * Scrapes LinkedIn jobs for Georgia, compares each job against existing database jobs,
   * and filters out duplicates based on normalized vacancy title and company name signatures.
   */
  async scrapeAndDeduplicateLinkedin(
    options: LinkedinScraperOptions & { saveToDb?: boolean; jobsToCompareAgainst?: JobData[] } = {},
  ): Promise<LinkedinDuplicateCheckResult> {
    this.logger.log('Starting LinkedIn scrape and deduplication against other job sources...');

    // 1. Scrape LinkedIn (use targeted scrapeJobs if location or page limits specified, otherwise multi-region all Georgia)
    const hasSpecificLocationOrPages = Boolean(options.location || options.startPage || options.maxPages);
    const linkedinRes = hasSpecificLocationOrPages
      ? await this.linkedinScraperService.scrapeJobs({
          keywords: options.keywords,
          location: options.location,
          startPage: options.startPage,
          maxPages: options.maxPages,
          delayBetweenRequests: options.delayBetweenRequests,
          fetchDescriptions: options.fetchDescriptions ?? false,
          descriptionLimit: options.descriptionLimit,
        })
      : await this.linkedinScraperService.scrapeAllGeorgiaJobs({
          keywords: options.keywords,
          postedWithinDays: options.postedWithinDays,
          fetchDescriptions: options.fetchDescriptions ?? false,
          descriptionLimit: options.descriptionLimit,
        });

    const linkedinJobs = linkedinRes.jobs || [];
    this.logger.log(`Scraped ${linkedinJobs.length} jobs from LinkedIn. Now checking for duplicates...`);

    // 2. Fetch existing database jobs to compare against
    const existingDbJobs = await this.jobRepo.find({
      select: ['id', 'vacancy', 'company', 'location', 'link'],
    });

    // 3. Build lookup maps/sets for existing jobs
    const existingSignatures = new Map<string, any>();
    const existingLinks = new Set<string>();

    const registerJob = (
      job: { vacancy?: string; company?: string; link?: string; location?: string; id?: number },
      source: string,
    ) => {
      if (job.link) {
        existingLinks.add(job.link.split('?')[0].trim().toLowerCase());
      }
      const v = this.normalizeText(job.vacancy || '');
      const c = this.normalizeText(job.company || '');
      if (v && c) {
        const sig = `${v}|${c}`;
        if (!existingSignatures.has(sig)) {
          existingSignatures.set(sig, {
            source,
            id: job.id,
            vacancy: job.vacancy,
            company: job.company,
            location: job.location,
            link: job.link,
          });
        }
      }
    };

    existingDbJobs.forEach((job) => registerJob(job, 'database'));

    if (options.jobsToCompareAgainst && options.jobsToCompareAgainst.length > 0) {
      options.jobsToCompareAgainst.forEach((job) => registerJob(job, 'provided_baseline'));
    }

    // 4. Deduplicate LinkedIn jobs against existing baseline + within-batch duplicates
    const duplicates: {
      linkedinJob: JobData;
      matchedWith?: any;
      matchedSignature: string;
      reason: string;
    }[] = [];
    const nonDuplicatedJobs: JobData[] = [];
    const seenBatchSignatures = new Set<string>();

    for (const job of linkedinJobs) {
      const cleanLink = (job.link || '').split('?')[0].trim().toLowerCase();
      const v = this.normalizeText(job.vacancy);
      const c = this.normalizeText(job.company);
      const sig = `${v}|${c}`;

      // Check duplicate by exact link
      if (cleanLink && existingLinks.has(cleanLink)) {
        duplicates.push({
          linkedinJob: job,
          matchedWith: { link: cleanLink },
          matchedSignature: sig,
          reason: 'Exact link match with existing job',
        });
        continue;
      }

      // Check duplicate by normalized vacancy and company
      if (existingSignatures.has(sig)) {
        const matched = existingSignatures.get(sig);
        duplicates.push({
          linkedinJob: job,
          matchedWith: matched,
          matchedSignature: sig,
          reason: `Matched ${matched.source || 'existing'} job with same vacancy title and company`,
        });
        continue;
      }

      // Check duplicate within the current LinkedIn batch
      if (seenBatchSignatures.has(sig)) {
        duplicates.push({
          linkedinJob: job,
          matchedWith: { source: 'linkedin_current_batch' },
          matchedSignature: sig,
          reason: 'Duplicate within current LinkedIn scrape batch',
        });
        continue;
      }

      seenBatchSignatures.add(sig);
      nonDuplicatedJobs.push(job);
    }

    const comparedAgainstCount = existingDbJobs.length + (options.jobsToCompareAgainst?.length || 0);

    const shouldSaveToDb = options.saveToDb !== false;
    let insertedToDbCount = 0;

    if (shouldSaveToDb && nonDuplicatedJobs.length > 0) {
      this.logger.log(`Inserting ${nonDuplicatedJobs.length} non-duplicated LinkedIn jobs into the database...`);
      await this.insertMany(nonDuplicatedJobs);
      insertedToDbCount = nonDuplicatedJobs.length;
      this.logger.log(`Insertion completed successfully! Saved ${insertedToDbCount} LinkedIn jobs into the database.`);
    }

    this.logger.log(
      `LinkedIn deduplication complete:
      - Total LinkedIn Scraped: ${linkedinJobs.length}
      - Compared Against: ${comparedAgainstCount} jobs
      - Non-duplicated (Unique): ${nonDuplicatedJobs.length}
      - Duplicates Found: ${duplicates.length}
      - Saved to Database: ${shouldSaveToDb} (${insertedToDbCount} inserted)`,
    );

    return {
      nonDuplicatedJobs,
      nonDuplicatedCount: nonDuplicatedJobs.length,
      duplicatesCount: duplicates.length,
      totalScraped: linkedinJobs.length,
      comparedAgainstCount,
      insertedToDbCount,
      savedToDb: shouldSaveToDb,
      duplicates,
      jobs: nonDuplicatedJobs,
      totalJobs: nonDuplicatedJobs.length,
    };
  }

  /**
   * Ids of jobs with empty/placeholder descriptions that still need enrichment (awork.ge excluded).
   */
  async getJobIdsNeedingEnrichment(): Promise<number[]> {
    const rows = await this.jobRepo
      .createQueryBuilder('job')
      .select('job.id', 'id')
      .where('(job.description IS NULL OR job.description = :empty OR job.description LIKE :shortDesc OR job.description LIKE :srLink) AND job.link NOT LIKE :aworkLink', {
        aworkLink: '%awork.ge%', // awork returns descriptions with the listing, nothing to fetch later
        empty: '',
        shortDesc: '%დეტალური ინფორმაციისთვის გადადით ბმულზე%',
        srLink: '%smartrecruiters.com%',
      })
      .getRawMany<{ id: number }>();
    return rows.map((r) => r.id);
  }

  /**
   * Fetches and stores the description for a single job. Returns true when a new description was saved.
   * Throws on fetch errors so the queue can retry.
   */
  async enrichJobDescription(jobId: number): Promise<boolean> {
    const job = await this.jobRepo.findOne({
      where: { id: jobId },
      select: ['id', 'link', 'vacancy', 'description'],
    });
    if (!job) return false;

    const desc = await this.fetchDescriptionForJob(job);
    if (desc && desc.trim().length > 0 && desc.trim() !== job.description) {
      // The salary usually comes with the description
      await this.jobRepo.update(job.id, {
        description: desc.trim(),
        salary: extractJobSalary({ vacancy: job.vacancy, description: desc }),
        applyEmail: extractApplyEmail(desc),
      });
      return true;
    }
    return false;
  }

  private async fetchDescriptionForJob(job: Pick<JobEntity, 'link' | 'description'>): Promise<string> {
    const link = job.link || '';
    if (link.includes('hr.ge') || link.includes('cv.ge') || link.includes('doctor.ge') || link.includes('chefs.ge')) {
      const parts = link.split('/');
      const id = parseInt(parts[parts.length - 1], 10);
      if (isNaN(id)) return '';
      let tenantId = 1;
      if (link.includes('cv.ge')) tenantId = 2;
      else if (link.includes('doctor.ge')) tenantId = 4;
      else if (link.includes('chefs.ge')) tenantId = 5;
      return this.hrGeScraperService.fetchDescription(tenantId, id);
    }
    if (link.includes('myjobs.ge') || link.includes('myjobs')) {
      const parts = link.split('/');
      const id = parseInt(parts[parts.length - 1], 10);
      return isNaN(id) ? '' : this.myjobsGeScraperService.fetchDescription(id);
    }
    if (link.includes('jobs.ge')) {
      return this.scraperService.fetchDescription(link);
    }
    if (link.includes('linkedin.com') || link.includes('linkedin')) {
      const match = link.match(/-(\d+)(?:\?|$)/) || link.match(/\/(\d+)(?:\?|$)/);
      return match ? this.linkedinScraperService.fetchJobDescription(match[1]) : '';
    }
    if (job.description && job.description.includes('smartrecruiters.com')) {
      return this.myjobsGeScraperService.fetchSmartRecruitersDescription(job.description);
    }
    return '';
  }
}
