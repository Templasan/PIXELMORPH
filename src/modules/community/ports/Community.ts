import type { Review } from '../domain/community';

export interface PostSummary {
  id: string;
  authorId: string;
  authorName: string;
  title: string;
  /** base64 JPEG, 480 px. */
  thumb: string;
  width: number;
  height: number;
  adjustments: Record<string, number>;
  createdAt: string;
  reviews: Review[];
  average: number | null;
  voiceCount: number;
}

export interface VoiceComment {
  id: string;
  authorId: string;
  authorName: string;
  durationMs: number;
  createdAt: string;
}

export interface NewPost {
  title: string;
  thumb: string;
  image: string;
  width: number;
  height: number;
  adjustments: Record<string, number>;
}

/** The community tables (supabase/community.sql). Failures reject with an Error. */
export interface CommunityGateway {
  posts(): Promise<PostSummary[]>;
  /** base64 JPEG, 1280 px. */
  image(postId: string): Promise<string>;
  /** Whether the server's signature still matches the post (RNF-003). */
  verify(postId: string): Promise<boolean>;
  publish(post: NewPost): Promise<string>;
  remove(postId: string): Promise<void>;
  /** Adds or replaces this person's review. */
  review(postId: string, score: number, comment: string): Promise<void>;
  voices(postId: string): Promise<VoiceComment[]>;
  /** base64 m4a. */
  voiceAudio(voiceId: string): Promise<string>;
  addVoice(postId: string, audio: string, durationMs: number): Promise<void>;
  removeVoice(voiceId: string): Promise<void>;
}
