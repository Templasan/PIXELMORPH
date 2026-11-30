import { supabase } from '@core/infrastructure/supabase';
import { averageScore, MAX_COMMENT_CHARS } from '../domain/community';
import type { CommunityGateway, NewPost, PostSummary, VoiceComment } from '../ports/Community';

interface Result {
  data: unknown;
  error: { message: string; code?: string } | null;
}

/** Postgres refused a duplicate: this person already reviewed the post. */
const UNIQUE_VIOLATION = '23505';

class CommunityError extends Error {
  constructor(
    message: string,
    readonly code?: string
  ) {
    super(message);
    this.name = 'CommunityError';
  }
}

// The builders' own types do not know the rows' shapes: each caller names its own.
async function call<T>(query: PromiseLike<unknown>): Promise<T> {
  const result = (await query) as Result;
  if (result.error) throw new CommunityError(result.error.message, result.error.code);
  return result.data as T;
}

interface PostRow {
  id: string;
  author_id: string;
  author_name: string;
  title: string;
  thumb: string;
  width: number;
  height: number;
  adjustments: Record<string, number>;
  created_at: string;
  community_reviews: {
    author_id: string;
    author_name: string;
    score: number;
    comment: string;
    created_at: string;
  }[];
  community_voice: { count: number }[];
}

/** The community in Supabase. Row level security and triggers decide authorship and signatures. */
export class SupabaseCommunity implements CommunityGateway {
  async posts(): Promise<PostSummary[]> {
    // shortcut: every post at once; page it once the community has more than a few hundred posts
    const rows = await call<PostRow[]>(
      supabase
        .from('community_posts')
        .select(
          'id,author_id,author_name,title,thumb,width,height,adjustments,created_at,' +
            'community_reviews(author_id,author_name,score,comment,created_at),community_voice(count)'
        )
        .neq('signature', '')
        .order('created_at', { ascending: false })
        .limit(200)
    );
    return rows.map((r) => {
      const reviews = r.community_reviews
        .map((v) => ({
          authorId: v.author_id,
          authorName: v.author_name,
          score: v.score,
          comment: v.comment,
          createdAt: v.created_at,
        }))
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
      return {
        id: r.id,
        authorId: r.author_id,
        authorName: r.author_name,
        title: r.title,
        thumb: r.thumb,
        width: r.width,
        height: r.height,
        adjustments: r.adjustments ?? {},
        createdAt: r.created_at,
        reviews,
        average: averageScore(reviews),
        voiceCount: r.community_voice[0]?.count ?? 0,
      };
    });
  }

  async image(postId: string): Promise<string> {
    const row = await call<{ image: string }>(
      supabase.from('community_images').select('image').eq('post_id', postId).single()
    );
    return row.image;
  }

  async verify(postId: string): Promise<boolean> {
    return (
      (await call<boolean | null>(supabase.rpc('verify_community_post', { post: postId }))) === true
    );
  }

  async publish(post: NewPost): Promise<string> {
    const row = await call<{ id: string }>(
      supabase
        .from('community_posts')
        .insert({
          title: post.title,
          thumb: post.thumb,
          width: post.width,
          height: post.height,
          adjustments: post.adjustments,
        })
        .select('id')
        .single()
    );
    // The picture signs the post (a trigger); a post without it stays hidden and is removed.
    try {
      await call(supabase.from('community_images').insert({ post_id: row.id, image: post.image }));
    } catch (error) {
      await this.remove(row.id).catch(() => undefined);
      throw error;
    }
    return row.id;
  }

  async remove(postId: string): Promise<void> {
    await call(supabase.from('community_posts').delete().eq('id', postId));
  }

  async review(postId: string, score: number, comment: string): Promise<void> {
    const text = comment.trim().slice(0, MAX_COMMENT_CHARS);
    try {
      await call(
        supabase.from('community_reviews').insert({ post_id: postId, score, comment: text })
      );
    } catch (error) {
      if (!(error instanceof CommunityError) || error.code !== UNIQUE_VIOLATION) throw error;
      const { data } = await supabase.auth.getSession();
      await call(
        supabase
          .from('community_reviews')
          .update({ score, comment: text })
          .eq('post_id', postId)
          .eq('author_id', data.session?.user.id ?? '')
      );
    }
  }

  async voices(postId: string): Promise<VoiceComment[]> {
    const rows = await call<
      {
        id: string;
        author_id: string;
        author_name: string;
        duration_ms: number;
        created_at: string;
      }[]
    >(
      supabase
        .from('community_voice')
        .select('id,author_id,author_name,duration_ms,created_at')
        .eq('post_id', postId)
        .order('created_at')
    );
    return rows.map((r) => ({
      id: r.id,
      authorId: r.author_id,
      authorName: r.author_name,
      durationMs: r.duration_ms,
      createdAt: r.created_at,
    }));
  }

  async voiceAudio(voiceId: string): Promise<string> {
    const row = await call<{ audio: string }>(
      supabase.from('community_voice').select('audio').eq('id', voiceId).single()
    );
    return row.audio;
  }

  async addVoice(postId: string, audio: string, durationMs: number): Promise<void> {
    await call(
      supabase.from('community_voice').insert({ post_id: postId, audio, duration_ms: durationMs })
    );
  }

  async removeVoice(voiceId: string): Promise<void> {
    await call(supabase.from('community_voice').delete().eq('id', voiceId));
  }
}
