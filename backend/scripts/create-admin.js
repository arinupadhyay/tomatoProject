/**
 * Creates the first admin of a new deployment. Run it in a shell on the server:
 *
 *   npm run admin:create -- --email you@example.com --phone +919800000000 --name "Your Name"
 *
 * It uses DATABASE_URL, shows which database that is, and asks for its name and then twice for the
 * password. The password is never shown, logged, or taken from an argument or a variable.
 *
 * Without a terminal, give the database name as an option and the password as the only line of
 * standard input:
 *
 *   npm run admin:create -- --email ... --phone ... --name ... --confirm-database tomato < password.txt
 */
import readline from 'node:readline';
import { Writable } from 'node:stream';
import { parseArgs } from 'node:util';
import { z } from 'zod';
import { env } from '../src/config/env.js';
import { disconnectMySQL, getPrismaClient } from '../src/config/mysql.js';
import { createFirstAdmin } from '../src/services/adminBootstrap.service.js';
import { registerSchema } from '../src/validators/auth.validator.js';

const USAGE = 'Usage: npm run admin:create -- --email EMAIL --phone PHONE --name "FULL NAME" [--confirm-database NAME]';

/** A problem to show without a stack trace. */
class UserError extends Error {}

const { email, phone, fullName } = registerSchema.body.shape;
const detailsSchema = z.object({ email, phone, name: fullName });
const passwordSchema = z
  .string()
  .min(14, 'The password must have at least 14 characters.')
  .max(128, 'The password must not have more than 128 characters.');

function parse(schema, value) {
  const result = schema.safeParse(value);
  if (!result.success) {
    const problems = result.error.issues.map((i) => [i.path.join('.'), i.message].filter(Boolean).join(': '));
    throw new UserError(problems.join('\n'));
  }
  return result.data;
}

function readOptions() {
  try {
    const { values } = parseArgs({
      options: {
        email: { type: 'string' },
        phone: { type: 'string' },
        name: { type: 'string' },
        'confirm-database': { type: 'string' },
      },
    });
    return values;
  } catch {
    // Not the original message: it would repeat an argument, which may be a password.
    throw new UserError(`Unknown or incomplete option. The password can't be an option.\n${USAGE}`);
  }
}

function describeDatabase() {
  let url;
  try {
    url = new URL(env.mysqlUrl);
  } catch {
    throw new UserError('DATABASE_URL is missing or not a valid URL.');
  }
  const name = decodeURIComponent(url.pathname.slice(1));
  if (!name) {
    throw new UserError('DATABASE_URL has no database name.');
  }
  return { name, host: url.host };
}

/** Asks one question on the terminal. With `hidden`, what is typed is not shown. */
function ask(question, { hidden = false } = {}) {
  const output = new Writable({
    write(chunk, encoding, done) {
      if (!hidden) process.stdout.write(chunk, encoding);
      done();
    },
  });
  if (hidden) process.stdout.write(question);
  return new Promise((resolve, reject) => {
    const prompt = readline.createInterface({ input: process.stdin, output, terminal: true });
    let answer = null;
    prompt.question(hidden ? '' : question, (line) => {
      answer = line;
      prompt.close();
    });
    prompt.once('close', () => {
      if (hidden) process.stdout.write('\n');
      if (answer === null) reject(new UserError('Stopped. Nothing was changed.'));
      else resolve(answer);
    });
  });
}

async function readPasswordFromInput() {
  let text = '';
  process.stdin.setEncoding('utf8');
  for await (const chunk of process.stdin) text += chunk;
  const password = text.replace(/^\uFEFF/, '').replace(/\r?\n$/, '');
  if (/[\r\n]/.test(password)) {
    throw new UserError('Standard input must contain only the password, on one line.');
  }
  return parse(passwordSchema, password);
}

async function askForPassword() {
  const password = parse(passwordSchema, await ask('Password (at least 14 characters): ', { hidden: true }));
  if ((await ask('Repeat the password: ', { hidden: true })) !== password) {
    throw new UserError('The passwords are different. Nothing was changed.');
  }
  return password;
}

async function main() {
  const options = readOptions();
  const details = parse(detailsSchema, options);
  const database = describeDatabase();
  const isTerminal = Boolean(process.stdin.isTTY);

  console.log(`Creating the first admin ${details.email} in database "${database.name}" on ${database.host}.`);
  let confirmed = options['confirm-database'];
  if (confirmed === undefined && isTerminal) {
    confirmed = await ask('Type the database name to continue: ');
  }
  if (confirmed !== database.name) {
    throw new UserError('The database name was not confirmed. Nothing was changed.');
  }

  const password = isTerminal ? await askForPassword() : await readPasswordFromInput();
  const admin = await createFirstAdmin({
    email: details.email,
    phone: details.phone,
    fullName: details.name,
    password,
  });
  console.log(`Admin created: ${admin.email} (${admin.id}). Sign in with POST /api/auth/login.`);
}

try {
  await main();
} catch (err) {
  process.exitCode = 1;
  // AppErrors are written for people. Anything else may contain connection details.
  const isExpected = err instanceof UserError || err?.name === 'AppError';
  console.error(isExpected ? err.message : `The admin could not be created (${err?.code ?? err?.errorCode ?? err?.name}). Check DATABASE_URL, the MySQL server and the migrations.`);
} finally {
  if (getPrismaClient()) await disconnectMySQL();
}
