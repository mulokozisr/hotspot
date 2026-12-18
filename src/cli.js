// Command-line admin tasks: `npm run create-admin -- <username>`
import { createInterface } from 'node:readline';
import { loadConfig } from './config.js';
import { openDatabase } from './db.js';
import { createAuth } from './auth.js';

// Reads a line without echoing it when run in a terminal.
function askHidden(question) {
  return new Promise((resolve) => {
    const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: process.stdin.isTTY });
    if (process.stdin.isTTY) rl._writeToOutput = (text) => { if (text.includes(question)) process.stdout.write(text); };
    rl.question(question, (answer) => { rl.close(); if (process.stdin.isTTY) process.stdout.write('\n'); resolve(answer); });
  });
}

async function main() {
  const [command, username] = process.argv.slice(2);
  if (command !== 'create-admin' || !username) {
    console.error('Usage: npm run create-admin -- <username>');
    process.exit(2);
  }
  const config = loadConfig();
  const db = openDatabase(config.database);
  const auth = createAuth({ db, secureCookies: config.secureCookies });
  const password = await askHidden('Password (10+ characters): ');
  const confirm = process.stdin.isTTY ? await askHidden('Repeat password: ') : password;
  if (password !== confirm) throw new Error('Passwords do not match.');
  const { updated } = await auth.createAdmin(username, password);
  console.log(updated ? `Password changed for ${username}; their sessions were signed out.` : `Admin ${username} created.`);
  db.close();
}

main().catch((error) => { console.error(error.message); process.exit(1); });
