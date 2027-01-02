import { Prisma } from '../../../prisma-content/generated/client';
import { ProjectRepository } from '../interfaces/project.repository.interface';
import { Project, ProjectCreateInput, ProjectIdentityRow, ProjectUpdateInput } from '../../types/project.types';
import { BasePagination } from '../../types/common.types';
import { BasePrismaRepository } from './base-prisma.repository';
import { prismaContent } from '../../core/prisma.content.service';

export class PrismaProjectRepository extends BasePrismaRepository<typeof prismaContent> implements ProjectRepository {
  constructor() {
    // Project lives in the Content DB after the multi-DB split.
    super(prismaContent);
  }

  // Helper pour les includes répétitifs
  private readonly includeConfig = {
    categories: {
      include: {
        category: {
          select: {
            id: true,
            name: true,
            description: true,
            createdAt: true,
            updatedAt: true
          }
        }
      }
    }
  } as const;

  async findAll(params: {
    page?: number;
    limit?: number;
    sort?: string;
    order?: 'asc' | 'desc';
    search?: string;
    categoryIds?: number[];
    excludeIds?: number[];
    searchIds?: number[];
    inCategoryIds?: number[];
  }): Promise<{
    data: Project[];
    pagination: BasePagination;
  }> {
    return this.executeWithErrorHandling(async () => {
      const {
        page = 1,
        limit = 10,
        sort = 'createdAt',
        order = 'desc',
        search,
        categoryIds,
        excludeIds,
        searchIds = [],
        inCategoryIds = []
      } = params;

      this.validatePaginationParams({ page, limit, sort, order });
      
      const where: Prisma.ProjectWhereInput = {};
      if (search) {
        where.OR = [
          { title: { contains: search, mode: 'insensitive' } },
          { desc: { contains: search, mode: 'insensitive' } },
          ...(searchIds.length > 0 ? [{ id: { in: searchIds } }] : [])
        ];
      }
      if (categoryIds && categoryIds.length > 0) {
        const own: Prisma.ProjectWhereInput = { categories: { some: { categoryId: { in: categoryIds } } } };
        where.AND = [inCategoryIds.length > 0 ? { OR: [own, { id: { in: inCategoryIds } }] } : own];
      }
      if (excludeIds && excludeIds.length > 0) {
        where.id = { notIn: excludeIds };
      }

      const { skip, take, orderBy } = this.buildQueryParams({ page, limit, sort, order });

      const total = await this.prismaClient.project.count({ where });
      const projects = await this.prismaClient.project.findMany({
        where,
        skip,
        take,
        orderBy,
        include: this.includeConfig
      });

      // Transformer les données pour correspondre au type Project
      const transformedProjects = projects.map((project: any) => ({
        ...project,
        categories: project.categories.map((pc: any) => pc.category)
      }));

      return {
        data: transformedProjects,
        pagination: this.buildPagination(total, page, limit)
      };
    }, 'finding all projects', { page: params.page, limit: params.limit, sort: params.sort, order: params.order, search: params.search, categoryIds: params.categoryIds });
  }

  async findById(id: number): Promise<Project | null> {
    return this.executeWithErrorHandling(
      async () => {
        const project = await this.prismaClient.project.findUnique({
          where: { id },
          include: this.includeConfig
        });

        if (!project) return null;

        return {
          ...project,
          categories: project.categories.map((pc: any) => pc.category)
        };
      },
      'finding project by ID',
      { id }
    );
  }

  async create(data: ProjectCreateInput): Promise<Project> {
    return this.executeWithErrorHandling(
      async () => {
        const { categoryIds, ...projectData } = data;
        
        const createData: Prisma.ProjectCreateInput = {
          title: projectData.title,
          desc: projectData.desc,
          logo: projectData.logo ?? '',
          banner: projectData.banner,
          token: projectData.token,
          twitter: projectData.twitter,
          discord: projectData.discord,
          telegram: projectData.telegram,
          website: projectData.website,
          defillamaSlug: projectData.defillamaSlug,
          ...(categoryIds && categoryIds.length > 0 ? {
            categories: {
              create: categoryIds.map(categoryId => ({
                categoryId
              }))
            }
          } : {})
        };

        const project = await this.prismaClient.project.create({
          data: createData,
          include: this.includeConfig
        });

        return {
          ...project,
          categories: (project as typeof project & { categories: { category: unknown }[] }).categories.map((pc) => pc.category)
        } as Project;
      },
      'creating project',
      { title: data.title }
    );
  }

  async update(id: number, data: ProjectUpdateInput): Promise<Project> {
    return this.executeWithErrorHandling(
      async () => {
        const { categoryIds, ...projectData } = data;
        
        // Si categoryIds est fourni, on supprime les anciennes et on ajoute les nouvelles
        if (categoryIds !== undefined) {
          await this.prismaClient.projectCategory.deleteMany({
            where: { projectId: id }
          });
        }

        const project = await this.prismaClient.project.update({
          where: { id },
          data: {
            ...projectData,
            ...(categoryIds && categoryIds.length > 0 ? {
              categories: {
                create: categoryIds.map(categoryId => ({
                  categoryId
                }))
              }
            } : {})
          },
          include: this.includeConfig
        });

        return {
          ...project,
          categories: project.categories.map((pc: any) => pc.category)
        };
      },
      'updating project',
      { id, ...data }
    );
  }

  async delete(id: number): Promise<void> {
    return this.executeWithErrorHandling(
      async () => {
        await this.prismaClient.project.delete({
          where: { id }
        });
      },
      'deleting project',
      { id }
    );
  }

  async existsByTitle(title: string): Promise<boolean> {
    return this.executeWithErrorHandling(
      async () => {
        const project = await this.prismaClient.project.findFirst({
          where: { title }
        });
        return !!project;
      },
      'checking if project exists by title',
      { title }
    );
  }

  async findIdentities(): Promise<ProjectIdentityRow[]> {
    return this.executeWithErrorHandling(
      async () => {
        const rows = await this.prismaClient.project.findMany({ select: { id: true, title: true, twitter: true, website: true, defillamaSlug: true, categories: { select: { categoryId: true }, take: 1 } } });
        return rows.map(({ categories, ...row }) => ({ ...row, categorised: categories.length > 0 }));
      },
      'finding the identity of every project',
      {}
    );
  }

  async findByCategory(categoryId: number): Promise<Project[]> {
    return this.executeWithErrorHandling(
      async () => {
        const projectCategories = await this.prismaClient.projectCategory.findMany({
          where: { categoryId },
          include: {
            project: {
              include: this.includeConfig
            }
          }
        });

        return projectCategories.map((pc: any) => ({
          ...pc.project,
          categories: pc.project.categories.map((cat: any) => cat.category)
        }));
      },
      'finding projects by category',
      { categoryId }
    );
  }

  async assignCategories(projectId: number, categoryIds: number[]): Promise<void> {
    return this.executeWithErrorHandling(
      async () => {
        await this.prismaClient.projectCategory.createMany({
          data: categoryIds.map(categoryId => ({
            projectId,
            categoryId
          })),
          skipDuplicates: true
        });
      },
      'assigning categories to project',
      { projectId, categoryIds }
    );
  }

  async removeCategories(projectId: number, categoryIds: number[]): Promise<void> {
    return this.executeWithErrorHandling(
      async () => {
        await this.prismaClient.projectCategory.deleteMany({
          where: {
            projectId,
            categoryId: {
              in: categoryIds
            }
          }
        });
      },
      'removing categories from project',
      { projectId, categoryIds }
    );
  }

  async getProjectCategories(projectId: number): Promise<any[]> {
    return this.executeWithErrorHandling(
      async () => {
        const projectCategories = await this.prismaClient.projectCategory.findMany({
          where: { projectId },
          include: {
            category: {
              select: {
                id: true,
                name: true,
                description: true,
                createdAt: true,
                updatedAt: true
              }
            }
          }
        });

        return projectCategories.map((pc: any) => pc.category);
      },
      'getting project categories',
      { projectId }
    );
  }
} 