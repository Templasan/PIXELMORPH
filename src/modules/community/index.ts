import { SupabaseCommunity } from './infrastructure/SupabaseCommunity';
import type { CommunityGateway } from './ports/Community';

export * from './domain/community';
export type { CommunityGateway, NewPost, PostSummary, VoiceComment } from './ports/Community';

/** US-35: community review, voice comments and signed posts. */
export function createCommunityModule(): CommunityGateway {
  return new SupabaseCommunity();
}
