import type { StepChange, WorkplaceState } from '../domain/workplace/workplaceState';

export type WorkplaceRole = 'owner' | 'editor' | 'viewer';

export interface Workplace {
  id: string;
  name: string;
  ownerId: string;
  archived: boolean;
  /** This user's role in it. */
  role: WorkplaceRole;
}

export interface WorkplaceMember {
  userId: string;
  name: string;
  role: WorkplaceRole;
  lastSeenAt: string | null;
}

export interface WorkplaceProjectRow {
  projectId: string;
  name: string;
  format: number;
}

export interface WorkplaceProjectBase extends WorkplaceProjectRow {
  /** Portable state (files as pmws:// keys). */
  base: WorkplaceState;
}

export interface WorkplaceStep {
  id: string;
  parentId: string | null;
  seq: number;
  authorId: string;
  change: StepChange;
}

/** The workplace tables in Supabase (supabase/workplaces.sql). Failures reject with CloudError. */
export interface WorkplaceCloud {
  list(): Promise<Workplace[]>;
  create(name: string): Promise<void>;
  setArchived(workplaceId: string, archived: boolean): Promise<void>;
  members(workplaceId: string): Promise<WorkplaceMember[]>;
  setRole(workplaceId: string, userId: string, role: 'editor' | 'viewer'): Promise<void>;
  /** Removes a member; with this user's own id it is leaving. */
  removeMember(workplaceId: string, userId: string): Promise<void>;
  createInvite(workplaceId: string, role: 'editor' | 'viewer'): Promise<string>;
  /** Joins with an invite; the workplace's id. Rejects with InviteError. */
  acceptInvite(token: string): Promise<string>;
  /** False when this user is no longer a member. */
  ping(workplaceId: string): Promise<boolean>;
  projects(workplaceId: string): Promise<WorkplaceProjectRow[]>;
  addProject(workplaceId: string, row: WorkplaceProjectBase & { files: string[] }): Promise<void>;
  getProject(workplaceId: string, projectId: string): Promise<WorkplaceProjectBase>;
  stepsAfter(workplaceId: string, projectId: string, seq: number): Promise<WorkplaceStep[]>;
  /** 'conflict' when another step already follows `parentId`. */
  pushStep(
    workplaceId: string,
    projectId: string,
    step: { parentId: string | null; change: StepChange; files: string[] }
  ): Promise<{ id: string; seq: number } | 'conflict'>;
  /** Calls back on every new step of the project; returns the unsubscribe. */
  subscribe(workplaceId: string, projectId: string, onStep: () => void): () => void;
}

/** The workplace's files on the media server (/ws routes). Failures reject with CloudError. */
export interface WorkplaceFiles {
  upload(workplaceId: string, projectId: string, key: string, localUri: string): Promise<void>;
  download(workplaceId: string, projectId: string, key: string, toUri: string): Promise<void>;
}

export class InviteError extends Error {
  constructor(readonly kind: 'invalid' | 'full' | 'signedOut' | 'failed') {
    super(kind);
    this.name = 'InviteError';
  }
}
