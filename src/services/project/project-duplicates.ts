import { CACHE_PREFIX, CACHE_TTL } from '../../constants/cache.constants';
import { cacheService } from '../../core/cache.service';
import { projectRepository } from '../../repositories';
import type { CategoryResponse } from '../../types/project.types';
import { groupProjects } from './project-identity';

/** A project the table holds more than once: the row the lists keep, and what is only said by the rows they leave out. */
export interface RepeatedProject {
  id: number;
  others: Array<{ id: number; title: string }>;
  /** Given when the kept row has no category and another row has: theirs, as the Directory lists it. */
  categories: CategoryResponse[] | null;
}

/** The projects typed more than once. Read once for every list and search; a write of a project clears it with the lists. */
export function repeatedProjects(): Promise<RepeatedProject[]> {
  return cacheService.getOrSet(
    `${CACHE_PREFIX.PROJECT}:repeated`,
    async () => {
      const groups = groupProjects(await projectRepository.findIdentities()).filter(({ others }) => others.length > 0);
      return Promise.all(
        groups.map(async ({ kept, others }): Promise<RepeatedProject> => {
          const source = kept.categorised ? undefined : others.find((row) => row.categorised);
          return { id: kept.id, others: others.map(({ id, title }) => ({ id, title })), categories: source ? await projectRepository.getProjectCategories(source.id) : null };
        })
      );
    },
    CACHE_TTL.MEDIUM
  );
}

/** The rows the lists leave out. */
export const leftOut = (repeated: readonly RepeatedProject[]): number[] => repeated.flatMap(({ others }) => others.map(({ id }) => id));
/** The kept rows whose other name holds `search`. */
export const namedLike = (repeated: readonly RepeatedProject[], search: string): number[] =>
  repeated.filter(({ others }) => others.some(({ title }) => title.toLowerCase().includes(search.toLowerCase()))).map(({ id }) => id);
/** The kept rows that are in one of `categoryIds` by another row only. */
export const categorisedIn = (repeated: readonly RepeatedProject[], categoryIds: readonly number[]): number[] =>
  repeated.filter(({ categories }) => categories?.some(({ id }) => categoryIds.includes(id))).map(({ id }) => id);
