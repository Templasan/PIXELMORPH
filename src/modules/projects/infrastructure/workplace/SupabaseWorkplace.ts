import { supabase } from '@core/infrastructure/supabase';
import { CloudError } from '../../ports/ProjectCloud';
import {
  InviteError,
  type Workplace,
  type WorkplaceCloud,
  type WorkplaceMember,
  type WorkplaceProjectBase,
  type WorkplaceProjectRow,
  type WorkplaceRole,
  type WorkplaceStep,
} from '../../ports/Workplace';
import {
  STEP_FORMAT,
  type StepChange,
  type WorkplaceState,
} from '../../domain/workplace/workplaceState';

interface Result<T> {
  data: T | null;
  error: { message: string; code?: string } | null;
  status: number;
}

/** Postgres refused a duplicate: another step already follows that parent, say. */
const UNIQUE_VIOLATION = '23505';

class DbError extends CloudError {
  constructor(
    kind: CloudError['kind'],
    readonly code: string | undefined,
    message: string
  ) {
    super(kind, message);
  }
}

// The query builders' own types do not know the embedded rows' shapes: each caller names its own.
async function call<T>(query: PromiseLike<unknown>): Promise<T> {
  const result = await query.then(
    (r) => r as Result<T>,
    () => {
      throw new CloudError('offline');
    }
  );
  if (result.error) {
    const s = result.status;
    const kind =
      !s || s === 503 ? 'offline' : s === 401 ? 'unauthorized' : s === 403 ? 'forbidden' : 'failed';
    throw new DbError(kind, result.error.code, result.error.message);
  }
  return result.data as T;
}

async function myId(): Promise<string> {
  const { data } = await supabase.auth.getSession();
  const id = data.session?.user.id;
  if (!id) throw new CloudError('unauthorized');
  return id;
}

/** The workplace tables (supabase/workplaces.sql). Row level security decides who sees what. */
export class SupabaseWorkplace implements WorkplaceCloud {
  async list(): Promise<Workplace[]> {
    const rows = await call<
      {
        role: WorkplaceRole;
        workplaces: {
          id: string;
          name: string;
          owner_id: string;
          archived_at: string | null;
        } | null;
      }[]
    >(
      supabase
        .from('workplace_members')
        .select('role,workplaces(id,name,owner_id,archived_at)')
        .eq('user_id', await myId())
    );
    return rows.flatMap((r) =>
      r.workplaces
        ? [
            {
              id: r.workplaces.id,
              name: r.workplaces.name,
              ownerId: r.workplaces.owner_id,
              archived: r.workplaces.archived_at !== null,
              role: r.role,
            },
          ]
        : []
    );
  }

  async create(name: string): Promise<void> {
    // No returning row: the owner becomes a member in a trigger, after the insert.
    await call(supabase.from('workplaces').insert({ name }));
  }

  async setArchived(workplaceId: string, archived: boolean): Promise<void> {
    await call(
      supabase
        .from('workplaces')
        .update({ archived_at: archived ? new Date().toISOString() : null })
        .eq('id', workplaceId)
    );
  }

  async members(workplaceId: string): Promise<WorkplaceMember[]> {
    const rows = await call<
      { user_id: string; display_name: string; role: WorkplaceRole; last_seen_at: string | null }[]
    >(
      supabase
        .from('workplace_members')
        .select('user_id,display_name,role,last_seen_at')
        .eq('workplace_id', workplaceId)
        .order('joined_at')
    );
    return rows.map((r) => ({
      userId: r.user_id,
      name: r.display_name,
      role: r.role,
      lastSeenAt: r.last_seen_at,
    }));
  }

  async setRole(workplaceId: string, userId: string, role: 'editor' | 'viewer'): Promise<void> {
    await call(
      supabase
        .from('workplace_members')
        .update({ role })
        .eq('workplace_id', workplaceId)
        .eq('user_id', userId)
    );
  }

  async removeMember(workplaceId: string, userId: string): Promise<void> {
    await call(
      supabase
        .from('workplace_members')
        .delete()
        .eq('workplace_id', workplaceId)
        .eq('user_id', userId)
    );
  }

  async createInvite(workplaceId: string, role: 'editor' | 'viewer'): Promise<string> {
    const row = await call<{ token: string }>(
      supabase
        .from('workplace_invites')
        .insert({ workplace_id: workplaceId, role })
        .select('token')
        .single()
    );
    return row.token;
  }

  async acceptInvite(token: string): Promise<string> {
    try {
      return await call<string>(supabase.rpc('accept_workplace_invite', { invite: token }));
    } catch (error) {
      const message = error instanceof Error ? error.message : '';
      if (message.includes('workplace_full')) throw new InviteError('full');
      if (message.includes('invite_invalid')) throw new InviteError('invalid');
      if (message.includes('not_signed_in') || (error as CloudError).kind === 'unauthorized') {
        throw new InviteError('signedOut');
      }
      throw error instanceof CloudError && error.kind === 'offline'
        ? error
        : new InviteError('failed');
    }
  }

  async ping(workplaceId: string): Promise<boolean> {
    const at = await call<string | null>(supabase.rpc('workplace_ping', { wp: workplaceId }));
    return at !== null;
  }

  async projects(workplaceId: string): Promise<WorkplaceProjectRow[]> {
    const rows = await call<{ project_id: string; name: string; format: number }[]>(
      supabase
        .from('workplace_projects')
        .select('project_id,name,format')
        .eq('workplace_id', workplaceId)
        .order('created_at', { ascending: false })
    );
    return rows.map((r) => ({ projectId: r.project_id, name: r.name, format: r.format }));
  }

  async addProject(
    workplaceId: string,
    row: WorkplaceProjectBase & { files: string[] }
  ): Promise<void> {
    await call(
      supabase.from('workplace_projects').insert({
        workplace_id: workplaceId,
        project_id: row.projectId,
        name: row.name,
        base: row.base,
        files: row.files,
        format: row.format,
      })
    );
  }

  async getProject(workplaceId: string, projectId: string): Promise<WorkplaceProjectBase> {
    const row = await call<{
      project_id: string;
      name: string;
      format: number;
      base: WorkplaceState;
    }>(
      supabase
        .from('workplace_projects')
        .select('project_id,name,format,base')
        .eq('workplace_id', workplaceId)
        .eq('project_id', projectId)
        .single()
    );
    return { projectId: row.project_id, name: row.name, format: row.format, base: row.base };
  }

  async stepsAfter(workplaceId: string, projectId: string, seq: number): Promise<WorkplaceStep[]> {
    const rows = await call<
      { id: string; parent_id: string | null; seq: number; author_id: string; op: StepChange }[]
    >(
      supabase
        .from('workplace_steps')
        .select('id,parent_id,seq,author_id,op')
        .eq('workplace_id', workplaceId)
        .eq('project_id', projectId)
        .gt('seq', seq)
        .order('seq')
    );
    return rows.map((r) => ({
      id: r.id,
      parentId: r.parent_id,
      seq: r.seq,
      authorId: r.author_id,
      change: r.op,
    }));
  }

  async pushStep(
    workplaceId: string,
    projectId: string,
    step: { parentId: string | null; change: StepChange; files: string[] }
  ): Promise<{ id: string; seq: number } | 'conflict'> {
    try {
      return await call<{ id: string; seq: number }>(
        supabase
          .from('workplace_steps')
          .insert({
            workplace_id: workplaceId,
            project_id: projectId,
            parent_id: step.parentId,
            op: step.change,
            files: step.files,
            app_version: `step-format-${STEP_FORMAT}`,
          })
          .select('id,seq')
          .single()
      );
    } catch (error) {
      if (error instanceof DbError && error.code === UNIQUE_VIOLATION) return 'conflict';
      throw error;
    }
  }

  subscribe(workplaceId: string, projectId: string, onStep: () => void): () => void {
    const channel = supabase
      .channel(`workplace-steps-${projectId}`)
      .on(
        'postgres_changes',
        {
          event: 'INSERT',
          schema: 'public',
          table: 'workplace_steps',
          filter: `project_id=eq.${projectId}`,
        },
        (payload) => {
          if ((payload.new as { workplace_id?: string }).workplace_id === workplaceId) onStep();
        }
      )
      .subscribe();
    return () => {
      void supabase.removeChannel(channel);
    };
  }
}
