import { scoreJobForCv, titleMatchesQuery } from './public-cv-search.service';
import { CvSummaryDetails } from './dto/cv-summary.dto';

const summary: CvSummaryDetails = {
  detectedRole: 'Frontend Developer',
  seniorityLevel: 'Mid',
  primarySkills: ['angular', 'typescript', 'rxjs'],
  secondarySkills: ['scss', 'git'],
  domains: ['web development'],
  locationPreference: 'Tbilisi',
  careerDirection: 'Frontend engineering',
  searchQueries: ['angular developer', 'frontend developer'],
};

/**
 * A full-length description around the given text. Short descriptions count as jobs.ge stubs
 * (STUB_DESCRIPTION_CHARS), which get neutral skill points; tests of normal skill scoring need real ones.
 */
const fullDescription = (text: string) =>
  `${text}. ${'We are a growing team building products used by thousands of customers every day. '.repeat(5)}`;
/** The SQL scoring path's descriptionLength for a full description. */
const FULL_LENGTH = 1000;

describe('scoreJobForCv', () => {
  it('scores a matching role with overlapping skills high', () => {
    const { match, matchedKeywords } = scoreJobForCv(
      { vacancy: 'Frontend Developer', description: fullDescription('Angular, TypeScript, RxJS and SCSS'), location: 'Tbilisi' },
      summary,
    );
    expect(match).toBeGreaterThanOrEqual(80);
    expect(matchedKeywords).toEqual(expect.arrayContaining(['frontend developer', 'angular', 'typescript']));
  });

  it('scores an unrelated role low', () => {
    const { match } = scoreJobForCv(
      { vacancy: 'Sales Manager', description: fullDescription('Retail sales and customer service'), location: 'Batumi' },
      summary,
    );
    expect(match).toBeLessThan(30);
  });

  it('penalizes a title two or more seniority levels away', () => {
    const base = { description: fullDescription('Angular, TypeScript'), location: 'Tbilisi' };
    const mid = scoreJobForCv({ vacancy: 'Frontend Developer', ...base }, summary).match;
    const lead = scoreJobForCv({ vacancy: 'Lead Frontend Developer', ...base }, { ...summary, seniorityLevel: 'Junior' }).match;
    expect(lead).toBeLessThan(mid);
  });

  it('does not match skills inside other words', () => {
    const { matchedKeywords } = scoreJobForCv(
      { vacancy: 'Designer', description: 'legit portfolio', location: '' },
      summary,
    );
    expect(matchedKeywords).not.toContain('git');
  });

  it('scores skills found by SQL (descriptionSkills) the same as the description text', () => {
    const fromText = scoreJobForCv(
      { vacancy: 'Frontend Developer', description: fullDescription('Angular, TypeScript, RxJS and SCSS'), location: 'Tbilisi' },
      summary,
    );
    const fromSql = scoreJobForCv(
      {
        vacancy: 'Frontend Developer',
        descriptionSkills: ['angular', 'typescript', 'rxjs', 'scss'],
        descriptionLength: FULL_LENGTH,
        location: 'Tbilisi',
      },
      summary,
    );
    expect(fromSql).toEqual(fromText);
  });

  it('matches a title written in another spelling, ending or language', () => {
    expect(titleMatchesQuery('Front-End Developer', 'Frontend Developer')).toBe(true);
    expect(titleMatchesQuery('Front End Developer', 'Frontend Developer')).toBe(true);
    expect(titleMatchesQuery('უფროსი Frontend ინჟინერი', 'Frontend Developer')).toBe(true);
    expect(titleMatchesQuery('Frontend დეველოპერის პოზიცია', 'Frontend დეველოპერი')).toBe(true);
    expect(titleMatchesQuery('ფრონტენდ დეველოპერი', 'Frontend Developer')).toBe(true);
    expect(titleMatchesQuery('Senior Frontend Developers', 'frontend developer')).toBe(true);
  });

  it('does not match a title missing a word of the query', () => {
    expect(titleMatchesQuery('Frontend Team Lead', 'Frontend Developer')).toBe(false);
    expect(titleMatchesQuery('Backend Developer', 'Frontend Developer')).toBe(false);
    expect(titleMatchesQuery('JavaScript Developer', 'Java Developer')).toBe(false);
    expect(titleMatchesQuery('ფრონტ ოფისის მენეჯერი', 'Frontend Developer')).toBe(false);
  });

  it('counts a Georgian city name as the Latin location preference', () => {
    const base = { vacancy: 'Frontend Developer', description: fullDescription('Angular, TypeScript') };
    const georgian = scoreJobForCv({ ...base, location: 'თბილისი' }, summary).match;
    const latin = scoreJobForCv({ ...base, location: 'Tbilisi' }, summary).match;
    expect(georgian).toBe(latin);
  });

  it('shows a matching title whose description is only a stub (jobs.ge)', () => {
    const stub = 'კომპანია აცხადებს ვაკანსიას Frontend დეველოპერის თანამდებობაზე. იხილეთ სრული ტექსტი: https://example.com';
    const { match } = scoreJobForCv(
      { vacancy: 'Frontend დეველოპერი', descriptionSkills: [], descriptionLength: stub.length, location: 'თბილისი' },
      summary, // its "frontend developer" query matches the Georgian title
    );
    expect(match).toBeGreaterThanOrEqual(60);
  });

  it('gives no skill points to a full description that lacks every CV skill', () => {
    const job = { vacancy: 'Frontend Developer', descriptionSkills: [], location: 'Tbilisi' };
    const full = scoreJobForCv({ ...job, descriptionLength: FULL_LENGTH }, summary).match;
    const stub = scoreJobForCv({ ...job, descriptionLength: 120 }, summary).match;
    // Title 50 + seniority 5 + location 5: only a stub, whose skills can't be checked, gets the neutral 14
    expect(full).toBe(60);
    expect(stub).toBe(74);
  });

  it('does not lift an unrelated title just because its description is a stub', () => {
    const { match } = scoreJobForCv(
      { vacancy: 'გაყიდვების მენეჯერი', descriptionSkills: [], descriptionLength: 120, location: 'თბილისი' },
      summary,
    );
    expect(match).toBeLessThan(30);
  });

  it('with descriptionSkills, still finds skills in the title', () => {
    const { matchedKeywords } = scoreJobForCv(
      { vacancy: 'Angular Developer', descriptionSkills: [], location: '' },
      summary,
    );
    expect(matchedKeywords).toContain('angular');
  });
});
