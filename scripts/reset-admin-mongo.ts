import { connectMongo, collection, closeMongo } from '../src/db/mongo.js';
import { hashPassword } from '../src/lib/crypto.js';
import readline from 'node:readline';

function ask(question: string): Promise<string> {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise(resolve => rl.question(question, answer => {
    rl.close();
    resolve(answer.trim());
  }));
}

function askHidden(question: string): Promise<string> {
  return new Promise(resolve => {
    const stdin = process.stdin;
    const stdout = process.stdout;

    stdout.write(question);
    stdin.resume();
    stdin.setRawMode?.(true);
    stdin.setEncoding('utf8');

    let answer = '';

    const cleanup = () => {
      stdin.setRawMode?.(false);
      stdin.pause();
      stdin.removeListener('data', onData);
      stdout.write('\n');
    };

    const onData = (char: string) => {
      if (char === '\u0003') {
        cleanup();
        process.exit(1);
      }
      if (char === '\r' || char === '\n') {
        cleanup();
        resolve(answer);
      } else if (char === '\u007f' || char === '\b') {
        answer = answer.slice(0, -1);
      } else {
        answer += char;
      }
    };

    stdin.on('data', onData);
  });
}

async function main() {
  await connectMongo();

  const email = (await ask('Existing admin email: ')).toLowerCase();
  const password = await askHidden('New password (hidden): ');

  if (password.length < 10 || !/[A-Za-z]/.test(password) || !/\d/.test(password)) {
    throw new Error('Password must be 10+ characters with at least one letter and one number.');
  }

  const admins = collection<any>('admins');

  const admin = await admins.findOne({
    emailLower: email,
    deletedAt: null,
  });

  if (!admin) {
    throw new Error('Admin not found. No database changes made.');
  }

  const passwordHash = await hashPassword(password);

  const result = await admins.updateOne(
    { _id: admin._id },
    {
      $set: {
        passwordHash,
        status: 'active',
        mustChangePassword: false,
        failedLogins: 0,
        lockedUntil: null,
        updatedAt: new Date(),
      },
    }
  );

  if (!result.modifiedCount) {
    throw new Error('Update failed; admin record was not modified.');
  }

  console.log('SUCCESS: Existing admin password updated in MongoDB.');
  console.log('Admin ID:', admin.id);
  console.log('Email:', email);
  console.log('Status: active');
  console.log('Password is not displayed.');
}

main()
  .catch(error => {
    console.error('ERROR:', error.message);
    process.exitCode = 1;
  })
  .finally(async () => {
    await closeMongo().catch(() => {});
  });
