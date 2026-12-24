#!/usr/bin/env tsx
/**
 * Typecho Password Reset Tool
 *
 * Reset a user's password in the D1 database (local or remote).
 *
 * Usage:
 *   # Reset password for local D1 (wrangler dev)
 *   pnpm run ops user reset-password --user admin --password newpass123
 *
 *   # Reset password for remote D1 (Cloudflare)
 *   pnpm run ops user reset-password --user admin --password newpass123 --target cloudflare
 *
 *   # Direct invocation
 *   pnpm exec tsx scripts/reset-password.ts --user admin --password newpass123 --target local
 *   pnpm exec tsx scripts/reset-password.ts --user admin --password newpass123 --target cloudflare
 *
 *   # List all users
 *   pnpm run ops user reset-password --list --target local
 *
 *   # Auto-generate a random password
 *   pnpm run ops user reset-password --user admin --target local
 */

import { spawnSync } from 'node:child_process';
import { randomBytes, pbkdf2Sync } from 'node:crypto';
import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const require = createRequire(import.meta.url);
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const projectRoot = path.resolve(__dirname, '..');
const WRANGLER_CLI = require.resolve('wrangler');

// ─── CLI Arguments ───────────────────────────────────────────────────────────

export interface ResetOptions {
  user: string;
  password: string;
  target: 'local' | 'cloudflare';
  d1Name: string;
  list: boolean;
  help?: boolean;
}

function readRequiredFlagValue(args: string[], index: number, flag: string): string {
  const next = args[index + 1];
  if (next === undefined || next === '') {
    throw new Error(`参数 ${flag} 缺少值`);
  }
  return next;
}

export function parseResetArgs(argv: string[]): ResetOptions {
  const opts: ResetOptions = {
    user: '',
    password: '',
    target: 'local',
    d1Name: 'typecho-cf-db',
    list: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    switch (flag) {
      case '--user':
      case '-u':
        opts.user = readRequiredFlagValue(argv, i, flag);
        i++;
        break;
      case '--password':
      case '-p':
        opts.password = readRequiredFlagValue(argv, i, flag);
        i++;
        break;
      case '--target':
      case '-t': {
        const value = readRequiredFlagValue(argv, i, flag);
        i++;
        if (value !== 'local' && value !== 'cloudflare') {
          throw new Error(`无效的 --target 值: "${value}"（仅支持 local 或 cloudflare）`);
        }
        opts.target = value;
        break;
      }
      case '--d1-name':
        opts.d1Name = readRequiredFlagValue(argv, i, flag);
        i++;
        break;
      case '--list':
      case '-l':
        opts.list = true;
        break;
      case '--help':
      case '-h':
        opts.help = true;
        break;
      default:
        break;
    }
  }

  return opts;
}

function parseArgs(): ResetOptions {
  try {
    const opts = parseResetArgs(process.argv.slice(2));
    if (opts.help) {
      printHelp();
      process.exit(0);
    }
    return opts;
  } catch (err) {
    console.error(`❌ ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}

function printHelp(): void {
  console.log(`
Typecho-CF Password Reset Tool
===============================

Usage:
  pnpm run ops user reset-password [options]

Options:
  --user, -u <name>       Username to reset password for (required unless --list)
  --password, -p <pass>   New password (auto-generated if omitted)
  --target, -t <target>   Target: "local" (default) or "cloudflare"
  --d1-name <name>        D1 database name (default: typecho-cf-db)
  --list, -l              List all users
  --help, -h              Show this help

Examples:
  # Reset admin password (local)
  pnpm run ops user reset-password --user admin --password newpass123

  # Reset admin password (remote/Cloudflare)
  pnpm run ops user reset-password --user admin --password newpass123 --target cloudflare

  # Auto-generate password (local)
  pnpm run ops user reset-password --user admin

  # List all users (local)
  pnpm run ops user reset-password --list

  # List all users (remote)
  pnpm run ops user reset-password --list --target cloudflare
`);
}

// ─── Password Hashing (matches src/lib/auth.ts — PBKDF2) ────────────────────

function generateSalt(length: number): string {
  const array = randomBytes(length);
  return Array.from(array)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

export function hashPassword(password: string): string {
  const iterations = 100000;
  const salt = generateSalt(16);
  const hash = pbkdf2Hash(password, salt, iterations);
  return `$PBKDF2$${iterations}$${salt}$${hash}`;
}

function pbkdf2Hash(password: string, salt: string, iterations: number): string {
  const derived = pbkdf2Sync(password, salt, iterations, 32, 'sha256');
  return derived.toString('hex');
}

function generateRandomPassword(length = 16): string {
  const chars = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789!@#$%';
  const bytes = randomBytes(length);
  return Array.from(bytes)
    .map((b) => chars[b % chars.length])
    .join('');
}

// ─── D1 Execution ────────────────────────────────────────────────────────────

export function buildD1ExecuteArgs(sqlFilePath: string, d1Name: string, remote: boolean): string[] {
  return [
    WRANGLER_CLI,
    'd1',
    'execute',
    d1Name,
    remote ? '--remote' : '--local',
    '--json',
    '--file',
    sqlFilePath,
  ];
}

export function buildResetPasswordUpdateSql(
  user: string,
  hashedPassword: string,
  authCode: string,
): string {
  const escapedUser = user.replace(/'/g, "''");
  const escapedHash = hashedPassword.replace(/'/g, "''");
  const escapedAuthCode = authCode.replace(/'/g, "''");
  return `UPDATE typecho_users SET password = '${escapedHash}', authCode = '${escapedAuthCode}' WHERE name = '${escapedUser}'`;
}

export function buildClearPasswordResetRequestsSql(uid: number, email?: string | null): string {
  const clauses = [`uid = ${Number(uid)}`];
  if (email) {
    const escapedMail = email.replace(/'/g, "''");
    clauses.push(`email = '${escapedMail}'`);
  }
  return `DELETE FROM typecho_password_reset_requests WHERE ${clauses.join(' OR ')}`;
}

export function extractWranglerChanges(output: string): number | null {
  const jsonMatch = output.match(/\[[\s\S]*\]/);
  if (!jsonMatch) return null;
  try {
    const parsed = JSON.parse(jsonMatch[0]);
    const entry = Array.isArray(parsed) ? parsed[0] : parsed;
    const changes = entry?.meta?.changes;
    return typeof changes === 'number' && Number.isFinite(changes) ? changes : null;
  } catch {
    return null;
  }
}

export function extractWranglerRows(output: string): any[] | null {
  const jsonMatch = output.match(/\[[\s\S]*\]/);
  if (!jsonMatch) return null;
  try {
    const results = JSON.parse(jsonMatch[0]);
    if (Array.isArray(results) && Array.isArray(results[0]?.results)) {
      return results[0].results;
    }
    return Array.isArray(results) ? results : null;
  } catch {
    return null;
  }
}

function runD1SqlFile(sql: string, d1Name: string, remote: boolean): {
  status: number | null;
  stdout: string;
  stderr: string;
  error?: Error;
} {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'typecho-reset-'));
  const sqlFile = path.join(tempDir, 'query.sql');
  fs.writeFileSync(sqlFile, sql, { encoding: 'utf-8', mode: 0o600 });
  try {
    const result = spawnSync(process.execPath, buildD1ExecuteArgs(sqlFile, d1Name, remote), {
      encoding: 'utf-8',
      stdio: ['pipe', 'pipe', 'pipe'],
      cwd: projectRoot,
      windowsHide: true,
    });
    return {
      status: result.status,
      stdout: result.stdout || '',
      stderr: result.stderr || '',
      error: result.error,
    };
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

function d1Execute(sql: string, d1Name: string, remote: boolean): string {
  const result = runD1SqlFile(sql, d1Name, remote);

  if (result.error || result.status !== 0) {
    const stderr = result.stderr || result.error?.message || '';
    const stdout = result.stdout || '';
    if (stderr.includes('no such table') || stdout.includes('no such table')) {
      console.error('❌ 数据库表不存在，请先运行安装向导或数据库迁移');
      process.exit(1);
    }
    console.error('❌ wrangler 执行失败:');
    if (stderr) console.error(stderr);
    if (stdout) console.error(stdout);
    process.exit(1);
  }

  return result.stdout;
}

// ─── List Users ──────────────────────────────────────────────────────────────

function listUsers(d1Name: string, remote: boolean): void {
  const targetLabel = remote ? 'Cloudflare (远程)' : '本地';
  console.log(`\n📋 用户列表 [${targetLabel}]\n`);

  const sql = 'SELECT uid, name, mail, screenName, [group], logged FROM typecho_users ORDER BY uid';
  const output = d1Execute(sql, d1Name, remote);
  const rows = extractWranglerRows(output);
  if (!rows) {
    console.log(output);
    return;
  }

  if (rows.length === 0) {
    console.log('  (无用户)');
    return;
  }

  console.log('  UID | 用户名          | 昵称            | 邮箱                    | 角色');
  console.log('  ' + '-'.repeat(80));
  for (const row of rows) {
    const uid = String(row.uid).padStart(3);
    const name = (row.name || '').padEnd(15);
    const screen = (row.screenName || '').padEnd(15);
    const mail = (row.mail || '').padEnd(23);
    const group = row.group || 'visitor';
    console.log(`  ${uid} | ${name} | ${screen} | ${mail} | ${group}`);
  }
  console.log(`\n  共 ${rows.length} 个用户\n`);
}

// ─── Reset Password ──────────────────────────────────────────────────────────

function resetPassword(
  user: string,
  password: string,
  d1Name: string,
  remote: boolean,
  passwordWasGenerated: boolean,
): void {
  const targetLabel = remote ? 'Cloudflare (远程)' : '本地';

  // 1. Check user exists
  console.log(`\n🔍 查找用户 "${user}" [${targetLabel}]...`);

  const escapedUser = user.replace(/'/g, "''");
  const checkSql = `SELECT uid, name, mail, screenName, [group] FROM typecho_users WHERE name = '${escapedUser}'`;
  const checkOutput = d1Execute(checkSql, d1Name, remote);
  const rows = extractWranglerRows(checkOutput) ?? [];

  if (rows.length === 0) {
    console.error(`❌ 用户 "${user}" 不存在`);
    console.log('\n💡 使用 --list 参数查看所有用户');
    process.exit(1);
  }

  const userInfo = rows[0];
  console.log(`  ✅ 找到用户: uid=${userInfo.uid}, 昵称="${userInfo.screenName || userInfo.name}", 角色=${userInfo.group}`);

  // 2. Hash new password and rotate authCode to invalidate existing sessions
  const hashedPassword = hashPassword(password);
  const newAuthCode = generateSalt(16);

  // 3. Update password and authCode via a 0o600 SQL file (avoiding argv leaks)
  console.log(`🔐 重置密码并撤销旧会话...`);
  const updateSql = buildResetPasswordUpdateSql(user, hashedPassword, newAuthCode);
  const updateOutput = d1Execute(updateSql, d1Name, remote);
  const changes = extractWranglerChanges(updateOutput);
  if (changes === 0) {
    console.error(`❌ 密码未更新（目标用户 "${user}" 受影响行数为 0）`);
    process.exit(1);
  }

  // 4. Best-effort cleanup of pending password reset requests for this user
  const clearSql = buildClearPasswordResetRequestsSql(Number(userInfo.uid), userInfo.mail);
  const clearResult = runD1SqlFile(clearSql, d1Name, remote);
  if (clearResult.error || clearResult.status !== 0) {
    const combined = `${clearResult.stderr}\n${clearResult.stdout}`;
    if (!/no such table/i.test(combined)) {
      console.warn('⚠️  未能清理待处理密码重置记录:', combined.trim().split('\n')[0] || `exit ${clearResult.status}`);
    }
  }

  console.log(`\n✅ 密码重置成功！`);
  console.log(`  用户名: ${user}`);
  console.log(`  新密码: ${passwordWasGenerated ? password : '********（使用传入的密码）'}`);
  console.log(`  目标:   ${targetLabel}`);
  console.log('');
}

// ─── Main ────────────────────────────────────────────────────────────────────

function main(): void {
  const opts = parseArgs();
  const remote = opts.target === 'cloudflare';

  if (opts.list) {
    listUsers(opts.d1Name, remote);
    return;
  }

  if (!opts.user) {
    console.error('❌ 请指定用户名 (--user <name>)');
    console.log('💡 使用 --help 查看帮助，--list 查看所有用户');
    process.exit(1);
  }

  // Auto-generate password if not provided
  let passwordWasGenerated = false;
  if (!opts.password) {
    opts.password = generateRandomPassword();
    passwordWasGenerated = true;
    console.log(`🎲 自动生成密码: ${opts.password}`);
  }

  resetPassword(opts.user, opts.password, opts.d1Name, remote, passwordWasGenerated);
}

const isMainModule = Boolean(process.argv[1]) &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isMainModule) {
  main();
}
