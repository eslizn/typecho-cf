import { sql } from 'drizzle-orm';
import { sqliteTable, text, integer, real, uniqueIndex, index } from 'drizzle-orm/sqlite-core';

// ==================== Users ====================
export const users = sqliteTable('typecho_users', {
  uid: integer('uid').primaryKey({ autoIncrement: true }),
  name: text('name'),
  password: text('password'),
  mail: text('mail'),
  url: text('url'),
  screenName: text('screenName'),
  created: integer('created').default(0),
  activated: integer('activated').default(0),
  logged: integer('logged').default(0),
  group: text('group').default('visitor'),
  authCode: text('authCode'),
}, (table) => [
  uniqueIndex('typecho_users_name').on(table.name),
  uniqueIndex('typecho_users_mail').on(table.mail),
  // Case-insensitive uniqueness matches comment impersonation protection;
  // SQLite expression indexes must omit table prefixes.
  uniqueIndex('typecho_users_screenName').on(sql`lower(\`screenName\`)`),
  // G4-1: scan-by-role for "list administrators" / permission counts.
  index('typecho_users_group').on(table.group),
]);

// ==================== Contents ====================
export const contents = sqliteTable('typecho_contents', {
  cid: integer('cid').primaryKey({ autoIncrement: true }),
  title: text('title'),
  slug: text('slug'),
  created: integer('created').default(0),
  modified: integer('modified').default(0),
  text: text('text'),
  order: integer('order').default(0),
  authorId: integer('authorId').default(0),
  template: text('template'),
  type: text('type').default('post'),
  status: text('status').default('publish'),
  password: text('password'),
  commentsNum: integer('commentsNum').default(0),
  allowComment: text('allowComment').default('0'),
  allowPing: text('allowPing').default('0'),
  allowFeed: text('allowFeed').default('0'),
  parent: integer('parent').default(0),
}, (table) => [
  // Revisions may reuse their parent's canonical slug, while every other
  // non-null content slug is unique across types.
  index('typecho_contents_slug').on(table.slug),
  uniqueIndex('typecho_contents_slug_unique').on(table.slug)
    .where(sql`${table.type} IS NOT 'revision' AND ${table.slug} IS NOT NULL`),
  index('typecho_contents_created').on(table.created),
  // G4-1: archive lookups (type='post' AND status='publish') and
  // author archives are the dominant front-end queries.
  index('typecho_contents_type_status_created').on(table.type, table.status, table.created),
  // sitemap.xml: ORDER BY modified DESC across published posts/pages.
  index('typecho_contents_type_status_modified').on(table.type, table.status, table.modified),
  index('typecho_contents_author_type_status_created').on(
    table.authorId,
    table.type,
    table.status,
    table.created,
  ),
  index('typecho_contents_type_status_order').on(table.type, table.status, table.order),
  index('typecho_contents_authorId').on(table.authorId),
  // attachment.parent points back at the owning content row.
  index('typecho_contents_parent').on(table.parent),
]);

// ==================== Comments ====================
export const comments = sqliteTable('typecho_comments', {
  coid: integer('coid').primaryKey({ autoIncrement: true }),
  cid: integer('cid').default(0),
  created: integer('created').default(0),
  author: text('author'),
  authorId: integer('authorId').default(0),
  ownerId: integer('ownerId').default(0),
  mail: text('mail'),
  url: text('url'),
  ip: text('ip'),
  agent: text('agent'),
  text: text('text'),
  type: text('type').default('comment'),
  status: text('status').default('approved'),
  parent: integer('parent').default(0),
}, (table) => [
  index('typecho_comments_cid').on(table.cid),
  index('typecho_comments_created').on(table.created),
  index('typecho_comments_cid_status_parent_created').on(
    table.cid,
    table.status,
    table.parent,
    table.created,
  ),
  index('typecho_comments_status_created').on(table.status, table.created),
  // G4-1: moderation queries filter by status (and ownerId for editors).
  index('typecho_comments_status_owner').on(table.status, table.ownerId),
]);

// ==================== Metas (Categories & Tags) ====================
export const metas = sqliteTable('typecho_metas', {
  mid: integer('mid').primaryKey({ autoIncrement: true }),
  name: text('name'),
  slug: text('slug'),
  type: text('type').notNull(),
  description: text('description'),
  count: integer('count').default(0),
  order: integer('order').default(0),
  parent: integer('parent').default(0),
}, (table) => [
  index('typecho_metas_slug').on(table.slug),
  // Unique (type, slug) prevents concurrent tag/category duplicates while
  // still serving the common (type, slug) lookup path.
  uniqueIndex('typecho_metas_type_slug').on(table.type, table.slug),
]);

// ==================== Relationships (Content <-> Meta) ====================
export const relationships = sqliteTable('typecho_relationships', {
  cid: integer('cid').notNull(),
  mid: integer('mid').notNull(),
}, (table) => [
  uniqueIndex('typecho_relationships_cid_mid').on(table.cid, table.mid),
  // G4-1: "posts in this category/tag" walks by mid.
  index('typecho_relationships_mid_cid').on(table.mid, table.cid),
]);

// ==================== Options ====================
export const options = sqliteTable('typecho_options', {
  name: text('name').notNull(),
  user: integer('user').notNull().default(0),
  value: text('value'),
}, (table) => [
  // user-first: loadOptions hot path is WHERE user = ?; (user, name) still
  // covers point lookups / ON CONFLICT(user, name).
  uniqueIndex('typecho_options_user_name').on(table.user, table.name),
]);

// ==================== Fields ====================
export const fields = sqliteTable('typecho_fields', {
  cid: integer('cid').notNull(),
  name: text('name').notNull(),
  type: text('type').default('str'),
  str_value: text('str_value'),
  int_value: integer('int_value').default(0),
  float_value: real('float_value').default(0),
}, (table) => [
  uniqueIndex('typecho_fields_cid_name').on(table.cid, table.name),
  index('typecho_fields_int_value').on(table.int_value),
  index('typecho_fields_float_value').on(table.float_value),
]);

// ==================== Login failure tracker ====================
// Persistent counter for the admin-login brute-force throttle. Keyed by
// client IP; failures within a sliding window accumulate here rather than
// in-isolate memory so an attacker cannot rotate isolates or spread load
// across PoPs to reset the counter.
export const loginFailures = sqliteTable('typecho_login_failures', {
  ip: text('ip').primaryKey(),
  failures: integer('failures').notNull().default(0),
  windowStartedAt: integer('windowStartedAt').notNull().default(0),
  bannedUntil: integer('bannedUntil').notNull().default(0),
});

export const passwordResetRequests = sqliteTable('typecho_password_reset_requests', {
  email: text('email').primaryKey(),
  lastSentAt: integer('lastSentAt').notNull().default(0),
  uid: integer('uid'),
  tokenHash: text('tokenHash'),
  expiresAt: integer('expiresAt'),
}, (table) => [
  uniqueIndex('typecho_password_reset_requests_tokenHash').on(table.tokenHash),
]);
