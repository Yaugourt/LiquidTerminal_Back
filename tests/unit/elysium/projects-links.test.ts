import { ELYSIUM_PROJECTS } from '../../../src/constants/elysium-projects';

describe('Elysium directory links', () => {
  // The directory was adapted from another one, whose referral codes came along.
  it('carry no referral code', () => {
    const urls = ELYSIUM_PROJECTS.map((project) => project.url).filter((url): url is string => Boolean(url));
    expect(urls.length).toBeGreaterThan(0);
    const withCode = urls.filter((url) => ['ref', 'referral', 'invite', 'aff'].some((key) => new URL(url).searchParams.has(key)));
    expect(withCode).toEqual([]);
  });
});
