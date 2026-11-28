import type { WorkplaceUseCase } from './application/usecases/WorkplaceUseCase';
import { CloudError } from './ports/ProjectCloud';

export { WorkplaceSession, type SessionStatus } from './application/usecases/WorkplaceUseCase';
export { InviteError } from './ports/Workplace';
export type { Workplace, WorkplaceMember, WorkplaceRole } from './ports/Workplace';

/** Web design preview only (docs/web-preview.md): no workplaces, every action is "offline". */
export function createWorkplace(): WorkplaceUseCase {
  const offline = async () => {
    throw new CloudError('offline');
  };
  const cloud = new Proxy({ list: async () => [] }, { get: (t, k) => (t as never)[k] ?? offline });
  return new Proxy(
    { cloud, orphans: async () => [] },
    {
      get: (t, k) => (t as never)[k] ?? offline,
    }
  ) as unknown as WorkplaceUseCase;
}
