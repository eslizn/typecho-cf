import { and, eq, isNull, lte, or } from 'drizzle-orm';
import { schema } from '@/db';

type VisibleContent = Pick<
  typeof schema.contents.$inferSelect,
  'type' | 'status' | 'created' | 'authorId'
>;

export interface ContentViewer {
  uid?: number | null;
  isLoggedIn?: boolean;
}

export function nowSeconds(now = Date.now()): number {
  return Math.floor(now / 1000);
}

/** Canonical condition for posts visible in public lists and resolvers. */
export function publishedPostCondition(now = nowSeconds()) {
  return and(
    eq(schema.contents.type, 'post'),
    eq(schema.contents.status, 'publish'),
    lte(schema.contents.created, now),
  );
}

/**
 * List visibility for archive queries: anonymous visitors see published posts,
 * while a logged-in author also sees their own `private` posts.
 */
export function visiblePostCondition(viewerUid?: number | null, now = nowSeconds()) {
  if (viewerUid && viewerUid > 0) {
    return and(
      eq(schema.contents.type, 'post'),
      lte(schema.contents.created, now),
      or(
        eq(schema.contents.status, 'publish'),
        and(eq(schema.contents.status, 'private'), eq(schema.contents.authorId, viewerUid)),
      ),
    );
  }
  return publishedPostCondition(now);
}

/** Content eligible for a public subscription. */
export function publicFeedCondition() {
  return and(
    eq(schema.contents.allowFeed, '1'),
    or(isNull(schema.contents.password), eq(schema.contents.password, '')),
  );
}

export function isCommentAutoClosed(
  created: number | null | undefined,
  options: { commentsAutoClose?: number | string | null; commentsPostTimeout?: number | string | null },
  now = nowSeconds(),
): boolean {
  const autoClose = Number(options.commentsAutoClose || 0);
  const timeout = Number(options.commentsPostTimeout || 0);
  if (!autoClose || !timeout || !created) return false;
  return (now - created) > timeout;
}

/** Public detail visibility, with author-only access for drafts/private/future content. */
export function canViewContent(
  content: VisibleContent,
  viewer: ContentViewer,
  now = nowSeconds(),
): boolean {
  const isAuthor = !!viewer.isLoggedIn && !!viewer.uid && viewer.uid === content.authorId;
  const isDraft = content.type?.endsWith('_draft');
  const isPrivate = content.status === 'private';
  const isPublished = content.status === 'publish' || content.status === 'hidden';
  const isFuture = (content.created ?? 0) > now;

  if (isDraft || isPrivate || (isPublished && isFuture)) return isAuthor;
  return isPublished;
}
