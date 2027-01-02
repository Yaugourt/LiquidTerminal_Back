import { BaseResponse } from './common.types';

// Types de base pour les projets
export interface Project {
  id: number;
  title: string;
  desc: string;
  logo: string;
  banner: string | null;
  token: string | null;
  twitter: string | null;
  discord: string | null;
  telegram: string | null;
  website: string | null;
  defillamaSlug: string | null;
  createdAt: Date;
  updatedAt: Date;
  categories?: CategoryResponse[];
}

// Types pour les opérations CRUD des projets
export interface ProjectCreateInput {
  title: string;
  desc: string;
  logo?: string; // Rendu optionnel pour supporter les uploads
  banner?: string;
  token?: string;
  twitter?: string;
  discord?: string;
  telegram?: string;
  website?: string;
  defillamaSlug?: string;
  categoryIds?: number[];
}

export interface ProjectUpdateInput extends Partial<ProjectCreateInput> {}

/** The columns of a row that say which project it is. */
export interface ProjectIdentity {
  title: string;
  twitter?: string | null;
  website?: string | null;
  defillamaSlug?: string | null;
}

export interface ProjectIdentityRow extends ProjectIdentity {
  id: number;
}

// Types de réponse pour les projets
export interface ProjectResponse extends BaseResponse {
  data: Project;
}

// Types de base pour les catégories
export interface CategoryResponse {
  id: number;
  name: string;
  description: string | null;
  createdAt: Date;
  updatedAt: Date;
}

// Types pour les opérations CRUD des catégories
export interface CategoryCreateInput {
  name: string;
  description?: string;
}

export interface CategoryUpdateInput {
  name?: string;
  description?: string;
}

// Type pour les catégories avec leurs projets associés
export interface CategoryWithProjects extends CategoryResponse {
  projects: {
    id: number;
    title: string;
    desc: string;
    logo: string;
    banner: string | null;
    token: string | null;
  }[];
}

