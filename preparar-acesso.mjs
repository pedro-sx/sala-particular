import { randomBytes, scryptSync } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';

const settings = new URL('acesso.local.json', import.meta.url);
const passwordFile = new URL('Senha da Sala.txt', import.meta.url);

try {
  await readFile(settings);
  console.log('O acesso já foi preparado.');
} catch (error) {
  if (error.code !== 'ENOENT') throw error;
  const senha = randomBytes(18).toString('base64url');
  const salt = randomBytes(16).toString('hex');
  const hash = scryptSync(senha, salt, 32).toString('hex');
  const key = randomBytes(32).toString('hex');
  await writeFile(passwordFile, senha + '\r\n', { flag: 'wx', mode: 0o600 });
  await writeFile(settings, JSON.stringify({ salt, hash, key }), { flag: 'wx', mode: 0o600 });
  console.log('Senha criada em Senha da Sala.txt.');
}
