import { WorkplaceUseCase } from './application/usecases/WorkplaceUseCase';
import { SupabaseWorkplace } from './infrastructure/workplace/SupabaseWorkplace';
import { WorkplaceMediaFiles } from './infrastructure/workplace/WorkplaceMediaFiles';
import { LocalWorkplaceStorage } from './infrastructure/workplace/LocalWorkplaceStorage';

export { WorkplaceSession, type SessionStatus } from './application/usecases/WorkplaceUseCase';
export { InviteError } from './ports/Workplace';
export type { Workplace, WorkplaceMember, WorkplaceRole } from './ports/Workplace';

/** US-34 workplaces. Kept out of index.ts, like sync.ts, so Jest suites do not load Supabase. */
export function createWorkplace(): WorkplaceUseCase {
  return new WorkplaceUseCase(
    new SupabaseWorkplace(),
    new WorkplaceMediaFiles(),
    new LocalWorkplaceStorage()
  );
}
